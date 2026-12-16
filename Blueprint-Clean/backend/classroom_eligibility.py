"""Private owner approval for a single educational purchase."""
from datetime import datetime, timezone
import hashlib
import hmac
import re
import secrets

from pymongo.errors import DuplicateKeyError

from auth import JWT_SECRET
from classroom_purchases import ReviewRequired


def _signature(body, shop, email, tier, seats):
    data = f"mab-education-approval-v1\n{shop.lower()}\n{email.strip().lower()}\n{tier}\n{seats}\n{body}"
    return hmac.new(JWT_SECRET.encode(), data.encode(), hashlib.sha256).hexdigest()


def issue_education_approval(shop, email, tier, seats, expires_at, method):
    """Run only after the owner independently verifies the institution."""
    if method not in ("school-email-verified", "affiliation-verified"):
        raise ValueError("Record which verification has been completed.")
    if (tier not in ("education", "education-expansion", "promotion") or
            type(seats) is not int or seats < 1 or expires_at.tzinfo is None or
            expires_at <= datetime.now(timezone.utc)):
        raise ValueError("Set the permitted educational tier, seat quantity and future timezone-aware expiry.")
    body = f"{int(expires_at.timestamp())}.{method}.{secrets.token_hex(16)}"
    return f"{body}.{_signature(body, shop, email, tier, seats)}"


async def claim_education_approval(orders, token, shop, email, tier, seats, order_id):
    if not isinstance(token, str) or not re.fullmatch(
        r"[0-9]{1,12}\.(school-email-verified|affiliation-verified)\.[0-9a-f]{32}\.[0-9a-f]{64}", token,
    ):
        raise ReviewRequired("Book this purchase privately with a verified school approval.")
    body, signature = token.rsplit(".", 1)
    if not hmac.compare_digest(signature, _signature(body, shop, email, tier, seats)):
        raise ReviewRequired("School approval does not match this purchaser, tier or quantity.")
    key = "education-approval:" + hashlib.sha256(token.encode()).hexdigest()
    target = {"shop": shop, "order": order_id}
    prior = await orders.find_one({"_id": key})
    if not prior:
        if int(body.split(".", 1)[0]) <= int(datetime.now(timezone.utc).timestamp()):
            raise ReviewRequired("School purchase approval expired.")
        try:
            await orders.insert_one({"_id": key, **target})
            return
        except DuplicateKeyError:
            prior = await orders.find_one({"_id": key})
    if not prior or any(prior.get(k) != v for k, v in target.items()):
        raise ReviewRequired("School purchase approval already belongs to another order.")
