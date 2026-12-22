# flake8: noqa: F401
"""Authentication schemas shared by Source classes."""

from .source_connection import AuthenticationMethod, OAuthType

__all__ = [
    "AuthenticationMethod",
    "OAuthType",
]
