"""Provider defects exercised against real fork classes; no live API claims."""
import asyncio
import importlib
import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock
os.environ.update(FIRST_SUPERUSER='worker@invalid', FIRST_SUPERUSER_PASSWORD='none', ENCRYPTION_KEY='none', STATE_SECRET='placeholder-thirty-two-characters-long', POSTGRES_HOST='unreachable.invalid', POSTGRES_USER='none', POSTGRES_PASSWORD='none', SVIX_JWT_SECRET='placeholder-thirty-two-characters-long')

class TenantEntities(unittest.TestCase):

    def test_timestamp_contract(self):
        for source in ['freshdesk', 'zendesk', 'salesforce', 'zoho_crm', 'servicenow']:
            module = importlib.import_module('airweave.platform.entities.' + source)
            parse = getattr(module, '_parse_dt', None) or module._parse_datetime
            with self.subTest(source=source):
                self.assertIsNone(parse(None))
                for bad in ['', 'not-a-date', '2026-02-30T00:00:00Z', {}]:
                    with self.assertRaises((ValueError, TypeError)):
                        parse(bad)

    def test_absent_dates_remain_absent_and_plain_fallback_does_not_become_html(self):
        from airweave.platform.entities.freshdesk import FreshdeskTicketEntity, FreshdeskConversationEntity
        ticket = FreshdeskTicketEntity.from_api({'id': 1, 'subject': 'Old ticket'}, web_url='https://acme.freshdesk.com/a/tickets/1')
        self.assertIsNone(ticket.created_at)
        self.assertIsNone(ticket.updated_at)
        conversation = FreshdeskConversationEntity.from_api({'id': 2, 'body': '<script>bad</script>'}, ticket_id=1, ticket_subject='Old ticket', ticket_url='url', breadcrumbs=[])
        self.assertIsNone(conversation.body_text)

class TenantWalks(unittest.IsolatedAsyncioTestCase):

    async def test_servicenow_create_has_no_password_credentials(self):
        from airweave.platform.sources.servicenow import ServiceNowSource
        from airweave.platform.configs.config import ServiceNowConfig
        auth = SimpleNamespace(get_token=AsyncMock(return_value='opaque'), supports_refresh=False)
        source = await ServiceNowSource.create(auth=auth, logger=SimpleNamespace(), http_client=SimpleNamespace(), config=ServiceNowConfig(base_url='https://acme.service-now.com'))
        self.assertEqual(source._table_url('incident'), 'https://acme.service-now.com/api/now/table/incident')

    async def test_freshdesk_historical_ticket_walk(self):
        from airweave.platform.sources.freshdesk import FreshdeskSource
        source = object.__new__(FreshdeskSource)
        source._domain = 'acme'
        seen = []

        async def pages(path, params=None):
            seen.append((path, params))
            yield {'id': 1, 'subject': 'Old'}
        source._paginate_list = pages
        self.assertEqual(len([x async for x in source._generate_ticket_entities()]), 1)
        self.assertEqual(seen, [('/tickets', {'updated_since': '1970-01-01T00:00:00Z', 'include': 'description'})])

class ProviderAllocation(unittest.TestCase):

    def test_trusted_allocation_code_beats_forbidden_without_masking_other_errors(self):
        from moat8_source_worker.failures import FailureLedger
        ledger = FailureLedger()
        ledger.names_allocation_errors(((403, ('REQUEST_LIMIT_EXCEEDED',)),))
        self.assertEqual(ledger.allocation_failure(403, {'retry-after': '60'}, b'[{"errorCode":"REQUEST_LIMIT_EXCEEDED"}]')['kind'], 'throttled')
        self.assertIsNone(ledger.allocation_failure(403, {}, b'[{"errorCode":"INSUFFICIENT_ACCESS"}]'))
        self.assertIsNone(ledger.allocation_failure(400, {}, b'{"code":"LIMIT_EXCEEDED"}'))

class PagingContracts(unittest.IsolatedAsyncioTestCase):

    async def test_zendesk_missing_collection_does_not_complete(self):
        from airweave.platform.sources.zendesk import ZendeskSource
        source = object.__new__(ZendeskSource)
        source.subdomain = 'acme'
        source._get = AsyncMock(return_value={'meta': {'has_more': False}})
        with self.assertRaises(ValueError):
            [x async for x in source._generate_user_entities()]

    async def test_salesforce_missing_records_does_not_complete(self):
        from airweave.platform.sources.salesforce import SalesforceSource
        source = object.__new__(SalesforceSource)
        source.instance_url = 'acme.my.salesforce.com'
        source.api_version = '58.0'
        source._get_object_fields = AsyncMock(return_value=['Id'])
        source._get = AsyncMock(return_value={'done': True})
        with self.assertRaises(ValueError):
            [x async for x in source._generate_contact_entities()]

    async def test_zoho_missing_data_or_nonboolean_completion_does_not_complete(self):
        from airweave.platform.sources.zoho_crm import ZohoCRMSource
        source = object.__new__(ZohoCRMSource)
        source.api_domain = 'https://www.zohoapis.eu'
        source._org_id = '1'
        source._logger = SimpleNamespace(info=lambda *args: None)
        for data in [{}, {'data': [], 'info': {'more_records': 0}}]:
            source._get = AsyncMock(return_value=data)
            with self.assertRaises(ValueError):
                [x async for x in source._generate_account_entities()]

class GitHubAllocation(unittest.TestCase):

    def test_only_declared_github_quota_headers_classify_403(self):
        from moat8_source_worker.failures import FailureLedger
        ledger = FailureLedger()
        headers = {'X-RateLimit-Remaining': '0', 'Retry-After': '2'}
        self.assertIsNone(ledger.allocation_failure(403, headers, b'{}'))
        ledger.reads_github_quota_headers(True)
        self.assertEqual(ledger.allocation_failure(403, headers, b'{}')['retryAfterMs'], 2000)
        self.assertIsNone(ledger.allocation_failure(401, headers, b'{}'))
        self.assertIsNone(ledger.allocation_failure(403, {'x-ratelimit-remaining': '1', 'retry-after': '2'}, b'{}'))
        self.assertIsNone(ledger.allocation_failure(403, {'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '999999999999999999999999'}, b'{}'))

class GitHubEmptyRepository(unittest.TestCase):

    def test_only_declared_commit_resolution_can_ignore_explicit_empty_409(self):
        from moat8_source_worker.failures import FailureLedger
        ledger = FailureLedger()
        body = b'{"code":"EMPTY_REPOSITORY"}'
        self.assertFalse(ledger.is_empty_github_repository(409, body, 'GET', '/repos/owner/repo/commits/HEAD'))
        ledger.reads_github_quota_headers(True)
        self.assertTrue(ledger.is_empty_github_repository(409, body, 'GET', '/repos/owner/repo/commits/HEAD'))
        self.assertTrue(ledger.is_empty_github_repository(409, b'{"error":{"code":"EMPTY_REPOSITORY"}}', 'GET', '/repos/owner/repo/commits/HEAD'))
        self.assertFalse(ledger.is_empty_github_repository(409, body, 'GET', '/repos/owner/repo/commits/HEAD', has_query=True))
        for status, path, response in [(404, '/repos/owner/repo/commits/HEAD', body), (409, '/repos/owner/repo/git/trees/head', body), (409, '/repos/owner/repo/commits/HEAD', b'{"message":"unavailable"}')]:
            self.assertFalse(ledger.is_empty_github_repository(status, response, 'GET', path))
if __name__ == '__main__':
    unittest.main()
