# app/clients/product_client.py
import os
import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry
from app.exceptions import ProductServiceUnavailableError
from app.observability import propagation_headers

TIMEOUT_SECONDS = 1

# total=1 berarti satu pengulangan, jadi paling banyak dua percobaan.
# Kasus terburuk: 2 x 1 detik = sekitar 2 detik, di bawah batas proxy gateway (3 detik).
retry = Retry(
    total=1,
    backoff_factor=0.1,
    backoff_jitter=0.1,
    status_forcelist=[408, 429, 502, 503, 504],
    allowed_methods=["GET"],
    respect_retry_after_header=True,
    raise_on_status=False,
)

# Satu sesi dipakai bersama, supaya koneksi bisa dipakai ulang.
session = requests.Session()
session.mount("http://", HTTPAdapter(max_retries=retry))
session.mount("https://", HTTPAdapter(max_retries=retry))


def product_exists(product_id):
    base_url = os.getenv("PRODUCT_SERVICE_URL", "http://localhost:3000")

    try:
        response = session.get(
            f"{base_url}/products/{product_id}",
            headers=propagation_headers(),  # ID request ikut ke product-service
            timeout=TIMEOUT_SECONDS,
        )
    except requests.RequestException as error:
        raise ProductServiceUnavailableError(
            "Product service tidak dapat dihubungi"
        ) from error

    if response.status_code == 404:
        return False

    if not response.ok:
        raise ProductServiceUnavailableError(
            f"Product service membalas error {response.status_code}"
        )

    return True