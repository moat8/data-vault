"""Pipedrive source implementation."""

from __future__ import annotations

from typing import Any, AsyncGenerator, Dict, Optional
from urllib.parse import urlencode
import re

from tenacity import retry, stop_after_attempt

from airweave.core.logging import ContextualLogger
from airweave.core.shared_models import RateLimitLevel
from airweave.domains.browse_tree.types import NodeSelectionData
from airweave.domains.sources.token_providers.protocol import SourceAuthProvider
from typing import Any as FileService  # STRIPPED: vendor FileService deleted, see backend/README.md
from airweave.domains.syncs.cursors.cursor import SyncCursor
from airweave.platform.configs.auth import PipedriveAuthConfig
from airweave.platform.configs.config import PipedriveConfig
from airweave.platform.decorators import source
from airweave.platform.entities._base import BaseEntity
from airweave.platform.entities.pipedrive import (
    PipedriveActivityEntity,
    PipedriveDealEntity,
    PipedriveLeadEntity,
    PipedriveNoteEntity,
    PipedriveOrganizationEntity,
    PipedrivePersonEntity,
    PipedriveProductEntity,
)
from airweave.platform.http_client.airweave_client import AirweaveHttpClient
from airweave.platform.sources._base import BaseSource
from airweave.platform.sources.http_helpers import raise_for_status
from airweave.platform.sources.retry_helpers import (
    retry_if_rate_limit_or_timeout,
    wait_rate_limit_with_backoff,
)
from airweave.schemas.source_connection import AuthenticationMethod


@source(
    name="Pipedrive",
    short_name="pipedrive",
    auth_methods=[AuthenticationMethod.DIRECT],
    auth_config_class=PipedriveAuthConfig,
    config_class=PipedriveConfig,
    labels=["CRM", "Sales"],
    supports_continuous=False,
    rate_limit_level=RateLimitLevel.ORG,
)
class PipedriveSource(BaseSource):
    """Pipedrive source connector integrates with the Pipedrive CRM API to extract CRM data.

    Synchronizes customer relationship management data including persons, organizations,
    deals, activities, products, leads, and notes.

    Uses API token authentication.
    """

    PIPEDRIVE_API_LIMIT = 100
    BASE_URL = "https://api.pipedrive.com/v1"

    @classmethod
    async def create(
        cls,
        *,
        auth: SourceAuthProvider,
        logger: ContextualLogger,
        http_client: AirweaveHttpClient,
        config: PipedriveConfig,
    ) -> PipedriveSource:
        """Create a new Pipedrive source instance."""
        instance = cls(auth=auth, logger=logger, http_client=http_client)
        instance._company_domain: Optional[str] = None
        return instance

    @retry(
        stop=stop_after_attempt(5),
        retry=retry_if_rate_limit_or_timeout,
        wait=wait_rate_limit_with_backoff,
        reraise=True,
    )
    async def _get(self, url: str) -> Dict:
        """Make authenticated GET request to Pipedrive API using API token."""
        response = await self.http_client.get(url, headers={"x-api-token": await self.auth.get_token()})
        if response.status_code == 401:
            await self.auth.force_refresh()
            response = await self.http_client.get(url, headers={"x-api-token": await self.auth.get_token()})
        raise_for_status(
            response,
            source_short_name=self.short_name,
            token_provider_kind=self.auth.provider_kind,
        )
        return response.json()

    async def _ensure_company_domain(self) -> Optional[str]:
        data = await self._get(f"{self.BASE_URL}/users/me")
        if data.get("success") is not True or not isinstance(data.get("data"), dict):
            raise ValueError("Pipedrive identity response is malformed")
        domain = data["data"].get("company_domain")
        if domain is not None:
            if not isinstance(domain, str) or not re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?", domain):
                raise ValueError("Pipedrive company domain is malformed")
            self._company_domain = domain
        return self._company_domain

    async def _paginate(self, endpoint: str) -> AsyncGenerator[Dict[str, Any], None]:
        """v2 uses opaque cursors; leads and notes retain v1 numeric offsets."""
        v2 = endpoint in {"persons", "organizations", "deals", "activities", "products"}
        position: Any = None if v2 else 0
        seen = set()
        seen_ids = set()
        for _ in range(1000):
            params = {"limit": self.PIPEDRIVE_API_LIMIT}
            if v2 and position is not None:
                params["cursor"] = position
            elif not v2:
                params["start"] = position
            base = "https://api.pipedrive.com/api/v2" if v2 else self.BASE_URL
            data = await self._get(f"{base}/{endpoint}?{urlencode(params)}")
            if data.get("success") is not True or not isinstance(data.get("data"), list):
                raise ValueError(f"Pipedrive {endpoint} collection is malformed")
            for item in data["data"]:
                if not isinstance(item, dict):
                    raise ValueError("Pipedrive collection item is malformed")
                identity = item.get("id")
                if endpoint == "leads":
                    valid_id = isinstance(identity, str) and bool(identity) and len(identity) <= 200
                else:
                    valid_id = isinstance(identity, int) and not isinstance(identity, bool) and identity > 0
                if not valid_id or identity in seen_ids:
                    raise ValueError("Pipedrive item identity is missing, malformed or repeated")
                seen_ids.add(identity)
                yield item
            additional = data.get("additional_data")
            if not isinstance(additional, dict):
                raise ValueError("Pipedrive pagination metadata is missing")
            if v2:
                if "next_cursor" not in additional:
                    raise ValueError("Pipedrive v2 next_cursor is missing")
                next_position = additional["next_cursor"]
                if next_position is None:
                    return
                if not isinstance(next_position, str) or not next_position or len(next_position) > 4096:
                    raise ValueError("Pipedrive next cursor is malformed")
            else:
                pagination = additional.get("pagination")
                if not isinstance(pagination, dict) or not isinstance(pagination.get("more_items_in_collection"), bool):
                    raise ValueError("Pipedrive v1 pagination metadata is malformed")
                if not pagination["more_items_in_collection"]:
                    return
                next_position = pagination.get("next_start")
                if not isinstance(next_position, int) or isinstance(next_position, bool) or next_position <= position:
                    raise ValueError("Pipedrive next offset does not advance")
            if next_position in seen:
                raise ValueError("Pipedrive pagination position repeated")
            seen.add(next_position)
            position = next_position
        raise ValueError("Pipedrive pagination exceeded the bounded traversal")

    async def _generate_person_entities(self) -> AsyncGenerator[BaseEntity, None]:
        """Generate Person entities from Pipedrive."""
        self.logger.info("Fetching Pipedrive persons...")
        count = 0
        async for person in self._paginate("persons"):
            yield PipedrivePersonEntity.from_api(person, company_domain=self._company_domain)
            count += 1
        self.logger.info(f"Fetched {count} Pipedrive persons")

    async def _generate_organization_entities(self) -> AsyncGenerator[BaseEntity, None]:
        """Generate Organization entities from Pipedrive."""
        self.logger.info("Fetching Pipedrive organizations...")
        count = 0
        async for org in self._paginate("organizations"):
            yield PipedriveOrganizationEntity.from_api(org, company_domain=self._company_domain)
            count += 1
        self.logger.info(f"Fetched {count} Pipedrive organizations")

    async def _generate_deal_entities(self) -> AsyncGenerator[BaseEntity, None]:
        """Generate Deal entities from Pipedrive."""
        self.logger.info("Fetching Pipedrive deals...")
        count = 0
        async for deal in self._paginate("deals"):
            yield PipedriveDealEntity.from_api(deal, company_domain=self._company_domain)
            count += 1
        self.logger.info(f"Fetched {count} Pipedrive deals")

    async def _generate_activity_entities(self) -> AsyncGenerator[BaseEntity, None]:
        """Generate Activity entities from Pipedrive."""
        self.logger.info("Fetching Pipedrive activities...")
        count = 0
        async for activity in self._paginate("activities"):
            yield PipedriveActivityEntity.from_api(activity, company_domain=self._company_domain)
            count += 1
        self.logger.info(f"Fetched {count} Pipedrive activities")

    async def _generate_product_entities(self) -> AsyncGenerator[BaseEntity, None]:
        """Generate Product entities from Pipedrive."""
        self.logger.info("Fetching Pipedrive products...")
        count = 0
        async for product in self._paginate("products"):
            yield PipedriveProductEntity.from_api(product, company_domain=self._company_domain)
            count += 1
        self.logger.info(f"Fetched {count} Pipedrive products")

    async def _generate_lead_entities(self) -> AsyncGenerator[BaseEntity, None]:
        """Generate Lead entities from Pipedrive."""
        self.logger.info("Fetching Pipedrive leads...")
        count = 0
        async for lead in self._paginate("leads"):
            yield PipedriveLeadEntity.from_api(lead, company_domain=self._company_domain)
            count += 1
        self.logger.info(f"Fetched {count} Pipedrive leads")

    async def _generate_note_entities(self) -> AsyncGenerator[BaseEntity, None]:
        """Generate Note entities from Pipedrive."""
        self.logger.info("Fetching Pipedrive notes...")
        count = 0
        async for note in self._paginate("notes"):
            yield PipedriveNoteEntity.from_api(note, company_domain=self._company_domain)
            count += 1
        self.logger.info(f"Fetched {count} Pipedrive notes")

    async def generate_entities(
        self,
        *,
        cursor: SyncCursor | None = None,
        files: FileService | None = None,
        node_selections: list[NodeSelectionData] | None = None,
    ) -> AsyncGenerator[BaseEntity, None]:
        """Generate all entities from Pipedrive.

        Yields:
            Pipedrive entities: Persons, Organizations, Deals, Activities, Products, Leads, Notes.
        """
        await self._ensure_company_domain()

        async for person_entity in self._generate_person_entities():
            yield person_entity

        async for org_entity in self._generate_organization_entities():
            yield org_entity

        async for deal_entity in self._generate_deal_entities():
            yield deal_entity

        async for activity_entity in self._generate_activity_entities():
            yield activity_entity

        async for product_entity in self._generate_product_entities():
            yield product_entity

        async for lead_entity in self._generate_lead_entities():
            yield lead_entity

        async for note_entity in self._generate_note_entities():
            yield note_entity

    async def validate(self) -> None:
        """Verify Pipedrive API token by pinging a lightweight endpoint."""
        await self._get(f"{self.BASE_URL}/users/me")
