"""The three peers Policy may call (01 §4: A Underwriting, B Billing, G Notify) - and no others."""

from dataclasses import dataclass

import httpx

from app.clients.billing import BillingClient
from app.clients.notify import NotifyClient
from app.clients.underwriting import UnderwritingClient
from app.config import Settings

PEER_TIMEOUT_S = 5.0
NOTIFY_TIMEOUT_S = 2.0


@dataclass
class Peers:
    underwriting: UnderwritingClient
    billing: BillingClient
    notify: NotifyClient

    @classmethod
    def from_settings(cls, settings: Settings, transport: httpx.BaseTransport | None = None) -> "Peers":
        key = settings.internal_api_key
        return cls(
            underwriting=UnderwritingClient(settings.underwriting_service_url, key, PEER_TIMEOUT_S, transport),
            billing=BillingClient(settings.billing_service_url, key, PEER_TIMEOUT_S, transport),
            notify=NotifyClient(settings.notify_service_url, key, NOTIFY_TIMEOUT_S, transport),
        )

    def close(self) -> None:
        for client in (self.underwriting, self.billing, self.notify):
            client.close()
