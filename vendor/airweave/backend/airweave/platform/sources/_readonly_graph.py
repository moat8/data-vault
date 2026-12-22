"""Closed Graph identifiers and complete collection traversal for read-only sources."""

from collections import deque
from urllib.parse import quote, urlsplit


def graph_id(value: str) -> str:
    """Encode one bounded provider identifier under the closed structural grammar."""
    if not isinstance(value, str) or not value or len(value.encode("utf-8")) > 2048:
        raise ValueError("Malformed Graph identifier")
    if any(ord(c) < 32 or ord(c) == 127 or c in "/\\?#" for c in value):
        raise ValueError("Malformed Graph identifier")
    return quote(value, safe="")


async def graph_values(source, url, params=None):
    """Read every page; failures and malformed paging remain visible to the worker."""
    collection = urlsplit(url)
    seen = set()
    while url:
        parsed = urlsplit(url)
        if (parsed.scheme != "https" or parsed.hostname != "graph.microsoft.com"
                or parsed.username or parsed.password or parsed.port not in (None, 443)
                or parsed.fragment or parsed.path != collection.path or url in seen):
            raise ValueError("Malformed Graph collection pagination")
        seen.add(url)
        page = await source._get(url, params=params)
        if not isinstance(page, dict) or not isinstance(page.get("value"), list):
            raise ValueError("Malformed Graph collection")
        for item in page["value"]:
            if not isinstance(item, dict):
                raise ValueError("Malformed Graph collection item")
            yield item
        url = page.get("@odata.nextLink")
        if url is not None and (not isinstance(url, str) or not url):
            raise ValueError("Malformed Graph collection pagination")
        params = None


async def graph_drive_files(source, collection_base, top=250, include_folders=False):
    """Breadth-first traversal without silently dropping deep or wide folder subtrees."""
    folders = deque([None])
    seen = set()
    while folders:
        folder = folders.popleft()
        if folder in seen:
            continue
        seen.add(folder)
        path = f"items/{graph_id(folder)}/children" if folder is not None else "root/children"
        params = {"$top": top, "$select": "id,name,size,description,createdDateTime,"
                  "lastModifiedDateTime,file,folder,parentReference,webUrl,createdBy,"
                  "lastModifiedBy,shared,deleted"}
        async for item in graph_values(source, f"{collection_base}/{path}", params):
            if item.get("deleted"):
                continue
            if "folder" in item:
                graph_id(item["id"])
                folders.append(item["id"])
                if include_folders:
                    yield item
            else:
                yield item
