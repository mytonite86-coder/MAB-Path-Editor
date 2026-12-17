from fastapi import FastAPI, APIRouter, HTTPException, Depends, status, Request
from fastapi.responses import JSONResponse
from dotenv import load_dotenv
from starlette.middleware.cors import CORSMiddleware
from motor.motor_asyncio import AsyncIOMotorClient
import asyncio
import os
import hmac
import logging
from pathlib import Path
from datetime import datetime, timezone
from typing import List, Optional
from bson import ObjectId
from urllib.parse import urlparse
import stripe

from models import (
    UserCreate,
    UserLogin,
    TokenResponse,
    UserResponse,
  
    PaymentPackageResponse,
    CreateCheckoutSessionRequest,
    CreateCheckoutSessionResponse,
    PaymentStatusResponse,
    CreateSvgSubscriptionCheckoutRequest,
    SvgSubscriptionQuoteRequest,
    SvgSubscriptionQuoteResponse,
)
from auth import (
    get_password_hash,
    verify_password,
    create_access_token,
    get_current_user,
    get_current_user_optional,
)
from signaldrift import build_signaldrift_event, forward_signaldrift_event
from checkout_attribution import (
    attribution_metadata,
    build_payment_completed_event,
    normalize_checkout_attribution,
)
from subscription_policy import has_any_entitlement, subscription_access_action
from individual_access import (
    individual_order_lines, is_refunded, purchase_key, record_grant, record_refund,
    record_shopify_individual_refund, remember_legacy_projection, remember_shopify_order,
    resolve_individual_access,
)
from classroom_licenses import register_classroom_routes
from classroom_shopify import register_classroom_shopify_routes
from activation_codes import (
    SHOPIFY_MAB_PRODUCT_ID,
    SHOPIFY_MAB_VARIANT_ID,
    claim_shopify_activation_delivery,
    decrypt_delivery_code,
    hash_activation_code,
    validate_activation_code,
    redeem_activation_code,
    ensure_activation_indexes,
    ensure_shopify_order_state_indexes,
    get_shopify_order_state,
    get_pending_redemption,
    issue_shopify_activation_code,
    mark_activation_complete,
    mark_shopify_activation_delivered,
    mark_shopify_activation_delivery_failed,
    record_shopify_order_state,
    shopify_license_key,
    verify_shopify_webhook,
)
from shopify_delivery import (
    normalize_shopify_customer_email,
    send_shopify_activation_email,
    send_shopify_fulfillment_email,
    send_classroom_purchase_email,
)
from fulfillment_router import build_fulfillment_route
from password_reset import register_password_reset_routes
from svg_shopify import (
    SVG_SHOPIFY_PRODUCTS,
    svg_license_key, issue_svg_license, validate_svg_code,
    redeem_svg_code, get_svg_redemption_for_user,
)
from fulfillment_store import (
    ensure_fulfillment_indexes,
    prepare_fulfillment,
    claim_fulfillment,
    get_fulfillment,
    mark_fulfillment_failed,
    mark_fulfillment_sent,
)
from checkout_origins import validate_checkout_origin
from readiness import build_readiness_report
from svg_subscription import (
    SVG_TOOL_CATALOG,
    SVG_PRICE_IDS,
    SVG_TOOL_PRICE_ENV,
    build_svg_checkout_plan,
    build_svg_checkout_session_parameters,
    parse_svg_product_ids,
    plan_svg_entitlement_transition,
    SvgSubscriptionSelectionError,
    quote_svg_subscription,
)


ROOT_DIR = Path(__file__).parent
load_dotenv(ROOT_DIR / ".env")

# MongoDB connection
mongo_url = os.environ["MONGO_URL"]
client = AsyncIOMotorClient(mongo_url)
db = client[os.environ["DB_NAME"]]

# Collections
users_collection = db.users
password_reset_limits = db.password_reset_limits

activation_codes_collection = db.activation_codes
shopify_order_states_collection = db.shopify_order_states
shopify_fulfillments_collection = db.shopify_fulfillments

from pydantic import BaseModel, Field

class RedeemActivationRequest(BaseModel):
    code: str = Field(min_length=37, max_length=37)

payment_transactions_collection = db.payment_transactions

# Create the main app without a prefix
app = FastAPI(title="CAD Blueprint API")


async def password_version_lookup(user_id):
    if not ObjectId.is_valid(user_id):
        return None
    account = await users_collection.find_one({"_id": ObjectId(user_id)}, {"password_version": 1})
    return account.get("password_version", 0) if account else None


app.state.password_version_lookup = password_version_lookup

# Create a router with the /api prefix
api_router = APIRouter(prefix="/api")

async def verified_shopify_webhook(request: Request, expected_topic: str):
    """Verify a Shopify webhook before returning its payload and shop."""
    raw_body = await request.body()
    signature = request.headers.get("X-Shopify-Hmac-Sha256", "")
    webhook_secret = os.environ.get("SHOPIFY_WEBHOOK_SECRET", "")

    if not verify_shopify_webhook(raw_body, signature, webhook_secret):
        raise HTTPException(
            status_code=401,
            detail="Invalid Shopify webhook signature.",
        )

    webhook_topic = request.headers.get("X-Shopify-Topic", "").strip().lower()

    if webhook_topic != expected_topic:
        raise HTTPException(
            status_code=400,
            detail="Unexpected Shopify webhook topic.",
        )

    try:
        payload = await request.json()
    except (TypeError, ValueError):
        raise HTTPException(
            status_code=400,
            detail="Invalid Shopify webhook JSON.",
        )
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="Invalid Shopify webhook payload.")

    shop_domain = request.headers.get("X-Shopify-Shop-Domain", "").strip().lower()
    allowed_shop = os.environ.get(
        "SHOPIFY_SHOP_DOMAIN",
        "vd1k2v-ew.myshopify.com",
    ).strip().lower()

    if not allowed_shop or not hmac.compare_digest(shop_domain, allowed_shop):
        raise HTTPException(
            status_code=403,
            detail="Unrecognized Shopify store.",
        )
    return payload, shop_domain


def require_shopify_order_id(payload: dict, field: str = "id") -> str:
    order_id = str(payload.get(field) or "")
    if not order_id.isdigit():
        raise HTTPException(status_code=400, detail="Invalid Shopify order ID.")
    return order_id


def mab_license_quantity(order: dict) -> int:
    quantity = 0
    line_items = order.get("line_items")
    if not isinstance(line_items, list):
        raise HTTPException(status_code=400, detail="Invalid Shopify line items.")

    for item in line_items:
        if not isinstance(item, dict):
            raise HTTPException(status_code=400, detail="Invalid Shopify line item.")
        is_mab = (
            str(item.get("product_id")) == SHOPIFY_MAB_PRODUCT_ID
            and str(item.get("variant_id")) == SHOPIFY_MAB_VARIANT_ID
        )
        if not is_mab:
            continue
        item_quantity = item.get("quantity")
        if type(item_quantity) is not int or item_quantity < 1:
            raise HTTPException(
                status_code=400,
                detail="Invalid M.A.B. license quantity.",
            )
        quantity += item_quantity
    return quantity


async def deliver_shopify_license(
    shop_domain: str,
    order_id: str,
    unit: int,
) -> str:
    """Claim and deliver one code, or reuse an already-completed delivery."""
    license_key = shopify_license_key(shop_domain, order_id, unit)
    record = await claim_shopify_activation_delivery(
        activation_codes_collection,
        license_key,
    )
    if record is None:
        existing = await activation_codes_collection.find_one({
            "shopify_license_key": license_key,
        })
        if existing and existing.get("delivery_status") == "delivered":
            return "already_delivered"
        return "delivery_in_progress"

    hold = await get_shopify_order_state(
        shopify_order_states_collection,
        shop_domain,
        order_id,
    )
    if hold and hold.get("state") in {"cancelled", "refunded"}:
        await mark_shopify_activation_delivery_failed(
            activation_codes_collection,
            license_key,
            reason="commerce_review_required",
        )
        raise HTTPException(
            status_code=409,
            detail="Order requires commerce review before delivery.",
        )

    try:
        code = decrypt_delivery_code(record["encrypted_delivery_code"])
        await asyncio.to_thread(
            send_shopify_activation_email,
            record["delivery_email"],
            code,
            order_id,
            unit,
        )
    except Exception:
        await mark_shopify_activation_delivery_failed(
            activation_codes_collection,
            license_key,
        )
        logger.exception(
            "M.A.B. activation delivery failed for a verified Shopify license."
        )
        raise HTTPException(
            status_code=503,
            detail="Activation delivery is temporarily unavailable.",
        )

    if not await mark_shopify_activation_delivered(
        activation_codes_collection,
        license_key,
    ):
        raise HTTPException(
            status_code=503,
            detail="Activation delivery confirmation is pending.",
        )
    return "delivered"


async def deliver_shopify_order(
    shop_domain: str, order_id: str, email: str, route: dict
):
    """Send exactly the applicable sections for a verified paid order.

    M.A.B. codes are always recovered from the original encrypted license
    record, including when retrying a previous failed SMTP attempt.
    """
    await prepare_fulfillment(
        shopify_fulfillments_collection, shop_domain, order_id, email, route
    )
    outbox = await claim_fulfillment(
        shopify_fulfillments_collection, shop_domain, order_id
    )
    if outbox is None:
        previous = await get_fulfillment(
            shopify_fulfillments_collection, shop_domain, order_id
        )
        complete = bool(previous and previous.get("send_status") == "delivered")
        return {
            "status": "delivered" if complete else "delivery_in_progress",
            "delivery_complete": complete,
            "mab_license_quantity": route["mab_license_quantity"],
            "product_type": route["product_type"],
        }

    claimed_keys = []
    activation_codes = []
    svg_codes = []
    sections = []
    try:
        # Check after claiming the order, before any external delivery.
        hold = await get_shopify_order_state(
            shopify_order_states_collection, shop_domain, order_id
        )
        if hold and hold.get("state") in {"cancelled", "refunded"}:
            raise HTTPException(
                status_code=409,
                detail="Order requires commerce review before delivery.",
            )

        for unit in range(1, route["mab_license_quantity"] + 1):
            key = shopify_license_key(shop_domain, order_id, unit)
            record = await claim_shopify_activation_delivery(
                activation_codes_collection, key
            )
            if record is None:
                prior = await activation_codes_collection.find_one({
                    "shopify_license_key": key,
                })
                if prior and prior.get("delivery_status") == "delivered":
                    continue
                raise HTTPException(
                    status_code=503,
                    detail="Activation delivery is already in progress.",
                )
            claimed_keys.append(key)
            activation_codes.append({
                "unit": unit,
                "activation_code": decrypt_delivery_code(
                    record["encrypted_delivery_code"]
                ),
            })

        # SVG licenses are issued before the outbox is claimed, like M.A.B.
        # Claim each code before emailing; delivered codes are not resent.
        for item in route.get("svg_licenses", []):
            for unit in range(1, item["quantity"] + 1):
                key = svg_license_key(
                    shop_domain, order_id, item["product_id"], item["variant_id"], unit
                )
                record = await claim_shopify_activation_delivery(
                    activation_codes_collection, key
                )
                if record is None:
                    prior = await activation_codes_collection.find_one({
                        "shopify_license_key": key,
                    })
                    if prior and prior.get("delivery_status") == "delivered":
                        continue
                    raise HTTPException(
                        status_code=503,
                        detail="SVG activation delivery is already in progress.",
                    )
                claimed_keys.append(key)
                svg_codes.append({
                    "unit": unit, "product_name": item["name"],
                    "activation_code": decrypt_delivery_code(record["encrypted_delivery_code"]),
                })

        if activation_codes:
            sections.append("mab_s1_activation")
        if svg_codes:
            sections.append("svg_lifetime_activation")
        if route["services"]:
            sections.append("service_scheduling")

        # No new email for a legacy order whose codes were already sent.
        provider_id = "previous_activation_delivery"
        if sections:
            if svg_codes:
                provider_id = await asyncio.to_thread(
                    send_shopify_fulfillment_email,
                    email,
                    order_id,
                    activation_codes,
                    route["services"],
                    route["timezone"],
                    svg_codes=svg_codes,
                )
            else:
                # Preserve legacy M.A.B./service sender signature.
                provider_id = await asyncio.to_thread(
                    send_shopify_fulfillment_email,
                    email,
                    order_id,
                    activation_codes,
                    route["services"],
                    route["timezone"],
                )

        for key in claimed_keys:
            if not await mark_shopify_activation_delivered(
                activation_codes_collection, key
            ):
                raise HTTPException(
                    status_code=503,
                    detail="Activation delivery confirmation is pending.",
                )

        if not await mark_fulfillment_sent(
            shopify_fulfillments_collection,
            shop_domain, order_id, provider_id, sections,
        ):
            raise HTTPException(
                status_code=503,
                detail="Fulfillment delivery confirmation is pending.",
            )
    except Exception as exc:
        for key in claimed_keys:
            await mark_shopify_activation_delivery_failed(
                activation_codes_collection, key
            )
        await mark_fulfillment_failed(
            shopify_fulfillments_collection, shop_domain, order_id,
            error_type=type(exc).__name__,
        )
        if isinstance(exc, HTTPException):
            raise
        logger.exception(
            "S&K Shopify fulfillment failed for order %s.", order_id
        )
        raise HTTPException(
            status_code=503,
            detail="Order email delivery is temporarily unavailable.",
        ) from exc

    return {
        "status": "delivered",
        "mab_license_quantity": route["mab_license_quantity"],
        "product_type": route["product_type"],
        "delivery_complete": True,
    }


@api_router.post("/shopify/webhooks/orders-paid")
async def shopify_order_paid(request: Request):
    """Route authenticated paid orders to license and/or service email."""
    order, shop_domain = await verified_shopify_webhook(
        request, "orders/paid"
    )
    order_id = require_shopify_order_id(order)

    if str(order.get("financial_status") or "").lower() != "paid":
        return {"status": "ignored", "reason": "not_paid"}
    if order.get("cancelled_at") is not None:
        return {"status": "ignored", "reason": "order_cancelled"}
    if order.get("refunds"):
        return {"status": "ignored", "reason": "order_refunded"}

    hold = await get_shopify_order_state(
        shopify_order_states_collection, shop_domain, order_id
    )
    if hold and hold.get("state") in {"cancelled", "refunded"}:
        return {"status": "ignored", "reason": "commerce_review_required"}

    try:
        route = build_fulfillment_route(order)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if route["product_type"] == "ignored":
        return {"status": "ignored", "reason": "not_supported_product"}

    try:
        delivery_email = normalize_shopify_customer_email(order)
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail="A valid purchaser email is required for fulfillment.",
        ) from exc

    await remember_shopify_order(
        users_collection.database.individual_shopify_orders, shop_domain, order_id,
        individual_order_lines(order, SHOPIFY_MAB_PRODUCT_ID, SHOPIFY_MAB_VARIANT_ID),
    )
    for unit in range(1, route["mab_license_quantity"] + 1):
        await issue_shopify_activation_code(
            activation_codes_collection,
            shop_domain,
            order_id,
            unit=unit,
            delivery_email=delivery_email,
        )

    for item in route.get("svg_licenses", []):
        for unit in range(1, item["quantity"] + 1):
            await issue_svg_license(
                activation_codes_collection, shop_domain, order_id,
                item, unit, delivery_email,
            )

    return await deliver_shopify_order(
        shop_domain, order_id, delivery_email, route
    )


@api_router.post("/shopify/webhooks/orders-create")
async def shopify_order_created(request: Request):
    """Route authenticated created orders to license and/or service email.

    This exists for $0 orders: they are paid at creation but produce no
    payment event, so orders/paid never fires for them. The body is a
    deliberate copy of shopify_order_paid: the Block 31 guardrail
    (tests/test_shared_svg_release.py) freezes the deployed MAB
    fulfillment functions, so that handler is left byte-identical. The
    paid gate and the at-least-once delivery claims in the shared body
    make a second fulfillment of the same order a no-op, so an order
    seen by both topics is still fulfilled only once. Non-paid
    creations are ignored by the same paid gate.
    """
    order, shop_domain = await verified_shopify_webhook(
        request, "orders/create"
    )
    order_id = require_shopify_order_id(order)

    if str(order.get("financial_status") or "").lower() != "paid":
        return {"status": "ignored", "reason": "not_paid"}
    if order.get("cancelled_at") is not None:
        return {"status": "ignored", "reason": "order_cancelled"}
    if order.get("refunds"):
        return {"status": "ignored", "reason": "order_refunded"}

    hold = await get_shopify_order_state(
        shopify_order_states_collection, shop_domain, order_id
    )
    if hold and hold.get("state") in {"cancelled", "refunded"}:
        return {"status": "ignored", "reason": "commerce_review_required"}

    try:
        route = build_fulfillment_route(order)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if route["product_type"] == "ignored":
        return {"status": "ignored", "reason": "not_supported_product"}

    try:
        delivery_email = normalize_shopify_customer_email(order)
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail="A valid purchaser email is required for fulfillment.",
        ) from exc

    await remember_shopify_order(
        users_collection.database.individual_shopify_orders, shop_domain, order_id,
        individual_order_lines(order, SHOPIFY_MAB_PRODUCT_ID, SHOPIFY_MAB_VARIANT_ID),
    )
    for unit in range(1, route["mab_license_quantity"] + 1):
        await issue_shopify_activation_code(
            activation_codes_collection,
            shop_domain,
            order_id,
            unit=unit,
            delivery_email=delivery_email,
        )

    for svg_item in route.get("svg_licenses", []):
        for unit in range(1, svg_item["quantity"] + 1):
            await issue_svg_license(
                activation_codes_collection,
                shop_domain,
                order_id,
                svg_item,
                unit,
                delivery_email,
            )

    return await deliver_shopify_order(
        shop_domain, order_id, delivery_email, route
    )


async def record_shopify_commerce_hold(
    shop_domain: str,
    order_id: str,
    state: str,
):
    await record_shopify_order_state(
        shopify_order_states_collection,
        shop_domain,
        order_id,
        state,
    )
    result = await activation_codes_collection.update_many(
        {"shop_domain": shop_domain, "shopify_order_id": order_id},
        {
            "$set": {
                "commerce_status": state,
                "commerce_review_required": True,
                "commerce_updated_at": datetime.now(timezone.utc),
            }
        },
    )
    return result.modified_count


@api_router.post("/shopify/webhooks/orders-cancelled")
async def shopify_order_cancelled(request: Request):
    payload, shop_domain = await verified_shopify_webhook(
        request,
        "orders/cancelled",
    )
    order_id = require_shopify_order_id(payload)
    affected = await record_shopify_commerce_hold(
        shop_domain,
        order_id,
        "cancelled",
    )
    return {"status": "recorded", "licenses_flagged": affected}


@api_router.post("/shopify/webhooks/refunds-create")
async def shopify_refund_created(request: Request):
    payload, shop_domain = await verified_shopify_webhook(
        request,
        "refunds/create",
    )
    order_id = require_shopify_order_id(payload, field="order_id")
    refund_items = payload.get("refund_line_items") or []
    mab_refund = any(
        str((entry.get("line_item") or {}).get("product_id"))
        == SHOPIFY_MAB_PRODUCT_ID
        and str((entry.get("line_item") or {}).get("variant_id"))
        == SHOPIFY_MAB_VARIANT_ID
        for entry in refund_items
        if isinstance(entry, dict)
    )
    svg_refund = any(
        (str((entry.get("line_item") or {}).get("product_id")),
         str((entry.get("line_item") or {}).get("variant_id")))
        in SVG_SHOPIFY_PRODUCTS
        for entry in refund_items if isinstance(entry, dict)
    )
    if refund_items and not mab_refund and not svg_refund:
        return {"status": "ignored", "reason": "not_supported_refund"}
    affected = await record_shopify_commerce_hold(
        shop_domain,
        order_id,
        "refunded",
    )
    revoked = await record_shopify_individual_refund(
        users_collection.database.individual_shopify_orders,
        users_collection.database.individual_purchases, shop_domain, order_id, payload,
    ) if mab_refund else 0
    return {"status": "recorded", "licenses_flagged": affected, "individual_units_matched": revoked}




# Configure logging
logging.basicConfig(
    level=logging.INFO, format="%(asctime)s - %(name)s - %(levelname)s - %(message)s"
)
logger = logging.getLogger(__name__)

STRIPE_API_KEY = os.environ.get("STRIPE_API_KEY", "")
ALL_PRODUCTS_LIFETIME_ENTITLEMENT = "all_products_lifetime"
ALL_PRODUCTS_LIFETIME_PROMOTION_CODE_ID = os.environ.get(
    "ALL_PRODUCTS_LIFETIME_PROMOTION_CODE_ID",
    "",
).strip()
SETTLED_PAYMENT_STATUSES = {"paid", "no_payment_required"}
MAB_SUBSCRIPTION_ENTITLEMENT = "mab_s1_subscription"
# Purchase identifiers map only to the existing permanent S1 entitlement.
MAB_PAYMENT_ENTITLEMENTS = {"mab_s1": "mab_s1", "mab_s1.5": "mab_s1"}
MAB_PERMANENT_ENTITLEMENTS = {
    "mab_s1",
    "mab_s1.5",
    "founder_lifetime",
    "complimentary_lifetime",
    ALL_PRODUCTS_LIFETIME_ENTITLEMENT,
}
SUCCESSFUL_CHECKOUT_EVENTS = {
    "checkout.session.completed",
    "checkout.session.async_payment_succeeded",
}

PREMIUM_PACKAGES = {
    "mab_s1_payment": {
        "package_id": "mab_s1.5_payment",
        "product_id": "mab_s1.5",
        "name": "M.A.B. S1.5",
        "description": (
            "Mobile CNC path editing, lightweight nesting, and supported combined export."
        ),
        "amount": 30.00,
        "currency": "usd",
        "billing_mode": "payment",
        "interval": None,
        "perks": [
            "Unlimited G-code editing",
            "Export edited CNC files",
            "Copy edited G-code",
            "Permanent M.A.B. S1 access with one-time payment",
        ],
    },

}


def configure_stripe() -> None:
    if not STRIPE_API_KEY:
        raise HTTPException(
            status_code=500,
            detail="Stripe API key is not configured",
        )

    stripe.api_key = STRIPE_API_KEY
def get_user_entitlements(user: dict) -> list[str]:
    entitlements = set(user.get("entitlements") or [])

    if MAB_SUBSCRIPTION_ENTITLEMENT in entitlements:
        entitlements.add("mab_s1")

    # Preserve access for existing M.A.B. premium customers.
    if user.get("is_premium", False):
        entitlements.add("mab_s1")

    return sorted(entitlements)


def build_user_response(
    user: dict,
    user_id: Optional[str] = None,
) -> UserResponse:
    resolved_user_id = user_id or str(user["_id"])

    return UserResponse(
        id=resolved_user_id,
        email=user["email"],
        username=user["username"],
        is_premium=user.get("is_premium", False),
        entitlements=get_user_entitlements(user),
        svg_lifetime_entitlements=user.get("svg_lifetime_entitlements", []),
        created_at=user["created_at"],
    )


def build_access_token_for_user(
    user_id: str,
    user: dict,
) -> str:
    return create_access_token(
        data={
            "sub": user_id,
            "email": user["email"],
            "is_premium": user.get("is_premium", False),
            "entitlements": get_user_entitlements(user),
            "password_version": user.get("password_version", 0),
        }
    )

def validate_origin_url(origin_url: str) -> str:
    try:
        return validate_checkout_origin(origin_url)
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail=str(exc),
        ) from exc


def build_checkout_return_urls(
    origin_url: str,
    product_id: str,
) -> tuple[str, str]:
    parsed = urlparse(origin_url)

    if parsed.scheme in {"http", "https"} and parsed.netloc:
        if parsed.netloc == "mytonite86-coder.github.io":
            if product_id == "mab_s1":
                base_url = (
                    f"{parsed.scheme}://{parsed.netloc}/MAB-Path-Editor"
                )
                return_target = f"{base_url}/path"

            elif product_id == "pathseal":
                base_url = (
                    f"{parsed.scheme}://{parsed.netloc}/svg-path-closer"
                )
                return_target = base_url

            else:
                return_target = origin_url.rstrip("/")
        else:
            base_url = origin_url.rstrip("/")

            if product_id == "mab_s1":
                return_target = f"{base_url}/path"
            else:
                return_target = base_url

        separator = "&" if "?" in return_target else "?"

        success_url = (
            f"{return_target}{separator}"
            "session_id={CHECKOUT_SESSION_ID}&checkout=success"
        )
        cancel_url = (
            f"{return_target}{separator}checkout=cancel"
        )

        return success_url, cancel_url

    separator = "&" if "?" in origin_url else "?"

    success_url = (
        f"{origin_url}{separator}"
        "session_id={CHECKOUT_SESSION_ID}&checkout=success"
    )
    cancel_url = (
        f"{origin_url}{separator}checkout=cancel"
    )

    return success_url, cancel_url
def stripe_value(stripe_object, key: str, default=None):
    if stripe_object is None:
        return default

    if isinstance(stripe_object, dict):
        return stripe_object.get(key, default)

    return getattr(stripe_object, key, default)


def stripe_id(stripe_object):
    if stripe_object is None:
        return None

    if isinstance(stripe_object, str):
        return stripe_object

    return stripe_value(stripe_object, "id")
def stripe_dict(stripe_object) -> dict:
    if stripe_object is None:
        return {}

    if isinstance(stripe_object, dict):
        return dict(stripe_object)

    to_dict = getattr(stripe_object, "to_dict", None)
    if callable(to_dict):
        return to_dict()

    to_dict_recursive = getattr(
        stripe_object,
        "to_dict_recursive",
        None,
    )

    if callable(to_dict_recursive):
        return to_dict_recursive()

    return {}


def get_subscription_period_end(subscription):
    period_end = stripe_value(
        subscription,
        "current_period_end",
    )

    if period_end is not None:
        return period_end

    items = stripe_value(subscription, "items", {}) or {}
    item_data = stripe_value(items, "data", []) or []

    if item_data:
        return stripe_value(
            item_data[0],
            "current_period_end",
        )

    return None

def checkout_promotion_code_ids(stripe_session) -> set[str]:
    promotion_code_ids: set[str] = set()
    discounts = stripe_value(stripe_session, "discounts", []) or []

    for discount in discounts:
        promotion_code_id = stripe_id(
            stripe_value(discount, "promotion_code")
        )
        if promotion_code_id:
            promotion_code_ids.add(promotion_code_id)

    return promotion_code_ids


def has_all_products_lifetime_promotion(stripe_session) -> bool:
    expected_id = ALL_PRODUCTS_LIFETIME_PROMOTION_CODE_ID

    if not expected_id:
        return False

    return any(
        hmac.compare_digest(expected_id, promotion_code_id)
        for promotion_code_id in checkout_promotion_code_ids(stripe_session)
    )


async def grant_product_entitlement(
    user_id: str,
    product_id: str,
) -> None:
    entitlements = [product_id]
    update_document = {
        "$addToSet": {
            "entitlements": product_id,
        }
    }

    if product_id == ALL_PRODUCTS_LIFETIME_ENTITLEMENT:
        entitlements.extend(["mab_s1", "pathseal"])
        update_document = {
            "$addToSet": {
                "entitlements": {
                    "$each": entitlements,
                }
            },
            "$set": {
                "is_premium": True,
            },
        }
    elif product_id in {"mab_s1", MAB_SUBSCRIPTION_ENTITLEMENT}:
        update_document["$set"] = {
            "is_premium": True,
        }

    await users_collection.update_one(
        {"_id": ObjectId(user_id)},
        update_document,
    )


async def revoke_product_entitlement(
    user_id: str,
    product_id: str,
) -> None:
    if product_id == "mab_s1":
        return

    if product_id == MAB_SUBSCRIPTION_ENTITLEMENT:
        user = await users_collection.find_one(
            {"_id": ObjectId(user_id)},
            {"entitlements": 1},
        )
        remaining_entitlements = set(
            (user or {}).get("entitlements") or []
        ) - {MAB_SUBSCRIPTION_ENTITLEMENT}
        await users_collection.update_one(
            {"_id": ObjectId(user_id)},
            {
                "$pull": {"entitlements": product_id},
                "$set": {
                    "is_premium": has_any_entitlement(
                        remaining_entitlements,
                        MAB_PERMANENT_ENTITLEMENTS,
                    )
                },
            },
        )
        return

    await users_collection.update_one(
        {"_id": ObjectId(user_id), "svg_lifetime_entitlements": {"$ne": product_id}},
        {
            "$pull": {
                "entitlements": product_id,
            }
        },
    )


async def apply_premium_upgrade(
    session_id: str,
    user_id: str,
    status_payload,
) -> bool:
    transaction = await payment_transactions_collection.find_one(
        {"session_id": session_id}
    )

    if not transaction:
        return False

    product_id = transaction.get(
        "product_id",
        "mab_s1",
    )

    if product_id not in MAB_PAYMENT_ENTITLEMENTS or transaction.get("user_id") != user_id:
        return False

    intent = stripe_id(stripe_value(status_payload, "payment_intent"))
    amount = stripe_value(status_payload, "amount_total")
    verified = (
        isinstance(intent, str) and intent.startswith("pi_")
        and stripe_value(status_payload, "payment_status") == "paid"
        and stripe_value(status_payload, "currency") == "usd"
        and type(amount) is int and amount > 0
    )
    ledger = users_collection.database.individual_purchases
    if not verified and (transaction.get("individual_purchase_schema") or transaction.get("individual_payment_intent")):
        return False
    if verified:
        bound = await payment_transactions_collection.update_one(
            {"session_id": session_id, "user_id": user_id, "$or": [
                {"individual_payment_intent": {"$exists": False}},
                {"individual_payment_intent": intent},
            ]},
            {"$set": {"individual_payment_intent": intent}},
        )
        if not bound.matched_count:
            return False
        if not await remember_legacy_projection(users_collection, user_id):
            return False
        if not await record_grant(ledger, "stripe", intent, user_id, session_id, amount):
            return False
        grant = await ledger.find_one({"_id": purchase_key("stripe", intent)})
        if is_refunded(grant):
            return False
    if transaction.get("processed_upgrade"):
        return True
    if not verified:
        # Preserve old flows without trustworthy receipt evidence as legacy access.
        await users_collection.update_one(
            {"_id": ObjectId(user_id)}, {"$set": {"individual_legacy_access": True}},
        )

    now_iso = datetime.now(timezone.utc).isoformat()

    update_result = await payment_transactions_collection.update_one(
        {
            "session_id": session_id,
            "processed_upgrade": {"$ne": True},
        },
        {
            "$set": {
                "status": stripe_value(
                    status_payload,
                    "status",
                    "complete",
                ),
                "payment_status": stripe_value(
                    status_payload,
                    "payment_status",
                    "paid",
                ),
                "amount_total": stripe_value(
                    status_payload,
                    "amount_total",
                ),
                "currency": stripe_value(
                    status_payload,
                    "currency",
                ),
                "metadata": stripe_dict(
                    stripe_value(
                        status_payload,
                        "metadata",
                    )
                ),
                "processed_upgrade": True,
                "access_active": True,
                "processed_at": now_iso,
                "updated_at": now_iso,
            }
        },
    )

    if update_result.modified_count == 0:
        return True



    await grant_product_entitlement(
        user_id,
        MAB_PAYMENT_ENTITLEMENTS[product_id],
    )

    return True


async def sync_product_subscription(
    subscription,
    event_type: Optional[str] = None,
) -> bool:
    subscription_id = stripe_id(subscription)

    if not subscription_id:
        return False

    metadata = stripe_dict(
        stripe_value(
            subscription,
            "metadata",
        )
    )

    user_id = metadata.get("user_id")
    package_id = metadata.get("package_id")
    product_id = metadata.get("product_id")

    transaction = await payment_transactions_collection.find_one(
        {
            "subscription_id": subscription_id,
        },
        sort=[("created_at", -1)],
    )

    if not transaction and user_id and package_id:
        transaction = await payment_transactions_collection.find_one(
            {
                "user_id": user_id,
                "package_id": package_id,
            },
            sort=[("created_at", -1)],
        )

    if transaction:
        user_id = user_id or transaction.get("user_id")
        package_id = package_id or transaction.get("package_id")
        product_id = product_id or transaction.get("product_id")

    if transaction and transaction.get("package_id") == "svg_micro_eco_lifetime":
        return False

    if package_id == "svg_micro_eco_selection":
        if not transaction or not user_id:
            logger.warning(
                "Could not resolve SVG subscription owner: %s",
                subscription_id,
            )
            return False

        if transaction.get("user_id") != user_id or (
            transaction.get("subscription_id")
            and transaction["subscription_id"] != subscription_id
        ):
            logger.warning("Rejected mismatched SVG subscription owner or identity")
            return False

        try:
            current_product_ids = parse_svg_product_ids(
                metadata.get("selected_product_ids")
            )
            previous_product_ids = list(
                transaction.get("selected_product_ids") or []
            )
            if not previous_product_ids:
                previous_metadata = transaction.get(
                    "subscription_metadata"
                ) or transaction.get("metadata") or {}
                previous_product_ids = parse_svg_product_ids(
                    previous_metadata.get("selected_product_ids")
                )
        except SvgSubscriptionSelectionError as exc:
            logger.warning(
                "Rejected SVG subscription metadata for %s: %s",
                subscription_id,
                str(exc),
            )
            return False

        if not transaction.get("subscription_id") and set(current_product_ids) != set(previous_product_ids):
            logger.warning("Rejected SVG selection inconsistent with pending checkout")
            return False

        if not current_product_ids:
            logger.warning(
                "Rejected empty SVG subscription selection: %s",
                subscription_id,
            )
            return False

        subscription_status = stripe_value(subscription, "status", "")
        transition = plan_svg_entitlement_transition(
            previous_product_ids,
            current_product_ids,
            subscription_status,
        )
        now_iso = datetime.now(timezone.utc).isoformat()
        update_fields = {
            "package_id": package_id,
            "product_id": "svg_micro_eco_selection",
            "subscription_id": subscription_id,
            "subscription_status": subscription_status,
            "selected_product_ids": current_product_ids,
            "subscription_metadata": metadata,
            "updated_at": now_iso,
        }
        if transition["action"] == "grant":
            update_fields["access_active"] = True
        elif transition["action"] == "revoke":
            update_fields["access_active"] = False
        if event_type:
            update_fields["last_event_type"] = event_type

        await payment_transactions_collection.update_one(
            {"_id": transaction["_id"]},
            {"$set": update_fields},
        )

        for entitlement_id in transition["grant"]:
            await grant_product_entitlement(user_id, entitlement_id)

        for entitlement_id in transition["revoke"]:
            user = await users_collection.find_one(
                {"_id": ObjectId(user_id)},
                {"entitlements": 1},
            )
            if ALL_PRODUCTS_LIFETIME_ENTITLEMENT in set(
                (user or {}).get("entitlements") or []
            ):
                continue
            other_active_subscription = (
                await payment_transactions_collection.find_one(
                    {
                        "_id": {"$ne": transaction["_id"]},
                        "user_id": user_id,
                        "$or": [
                            {"package_id": "svg_micro_eco_selection", "selected_product_ids": entitlement_id},
                            {"product_id": entitlement_id},
                        ],
                        "access_active": True,
                    }
                )
            )
            if not other_active_subscription:
                await revoke_product_entitlement(
                    user_id,
                    entitlement_id,
                )

        return True

    if not product_id:
        product_id = {
            "pathseal_monthly": "pathseal",
            "mab_s1_monthly": "mab_s1",
        }.get(package_id)

    if not user_id or product_id not in {"pathseal", "mab_s1"}:
        logger.warning(
            "Could not resolve product subscription owner: %s",
            subscription_id,
        )
        return False

    subscription_status = stripe_value(
        subscription,
        "status",
        "",
    )

    update_fields = {
        "product_id": product_id,
        "subscription_id": subscription_id,
        "subscription_status": subscription_status,
        "customer_id": stripe_id(
            stripe_value(
                subscription,
                "customer",
            )
        ),
        "current_period_end": get_subscription_period_end(
            subscription
        ),
        "cancel_at_period_end": bool(
            stripe_value(
                subscription,
                "cancel_at_period_end",
                False,
            )
        ),
        "canceled_at": stripe_value(
            subscription,
            "canceled_at",
        ),
        "ended_at": stripe_value(
            subscription,
            "ended_at",
        ),
        "latest_invoice_id": stripe_id(
            stripe_value(
                subscription,
                "latest_invoice",
            )
        ),
        "subscription_metadata": metadata,
        "updated_at": datetime.now(
            timezone.utc
        ).isoformat(),
    }

    if event_type:
        update_fields["last_event_type"] = event_type

    access_action = subscription_access_action(subscription_status)

    if access_action == "grant":
        update_fields["access_active"] = True

    elif access_action == "revoke":
        update_fields["access_active"] = False

    if transaction:
        await payment_transactions_collection.update_one(
            {
                "_id": transaction["_id"],
            },
            {
                "$set": update_fields,
            },
        )

    entitlement_id = (
        MAB_SUBSCRIPTION_ENTITLEMENT
        if product_id == "mab_s1"
        else "pathseal"
    )

    if access_action == "grant":
        await grant_product_entitlement(
            user_id,
            entitlement_id,
        )

    elif access_action == "revoke":
        other_active_subscription = (
            await payment_transactions_collection.find_one(
                {
                    "user_id": user_id,
                    "product_id": product_id,
                    "subscription_id": {
                        "$ne": subscription_id,
                    },
                    "access_active": True,
                }
            )
        )

        if not other_active_subscription:
            await revoke_product_entitlement(
                user_id,
                entitlement_id,
            )

    return True


async def track_pathseal_payment_completed(transaction: dict) -> None:
    """Forward one trusted payment event without blocking customer access."""
    now_iso = datetime.now(timezone.utc).isoformat()
    claim = await payment_transactions_collection.update_one(
        {
            "_id": transaction["_id"],
            "signaldrift_payment_event_state": {
                "$nin": ["sending", "sent"],
            },
        },
        {
            "$set": {
                "signaldrift_payment_event_state": "sending",
                "signaldrift_payment_event_claimed_at": now_iso,
            }
        },
    )

    if claim.modified_count == 0:
        return

    payload = build_payment_completed_event(
        transaction,
        occurred_at=now_iso,
    )

    try:
        await forward_signaldrift_event(payload)
    except Exception as exc:
        await payment_transactions_collection.update_one(
            {"_id": transaction["_id"]},
            {
                "$set": {
                    "signaldrift_payment_event_state": "failed",
                    "signaldrift_payment_event_error_at": (
                        datetime.now(timezone.utc).isoformat()
                    ),
                }
            },
        )
        logger.warning(
            "PathSeal access granted, but payment analytics failed for %s: %s",
            transaction.get("session_id"),
            str(exc),
        )
        return

    await payment_transactions_collection.update_one(
        {"_id": transaction["_id"]},
        {
            "$set": {
                "signaldrift_payment_event_state": "sent",
                "signaldrift_payment_event_sent_at": (
                    datetime.now(timezone.utc).isoformat()
                ),
            },
            "$unset": {
                "signaldrift_payment_event_error_at": "",
            },
        },
    )


async def process_checkout_session(
    stripe_session,
    event_type: Optional[str] = None,
) -> bool:
    session_id = stripe_id(stripe_session)

    if not session_id:
        return False

    transaction = await payment_transactions_collection.find_one(
        {
            "session_id": session_id,
        }
    )

    if not transaction:
        logger.warning(
            "No local transaction found for Stripe session: %s",
            session_id,
        )
        return False

    metadata = stripe_dict(
        stripe_value(
            stripe_session,
            "metadata",
        )
    )

    if transaction.get("package_id") == "svg_micro_eco_lifetime":
        # Only signed success events may fulfill lifetime purchases. Status polling
        # cannot grant access, and metadata never chooses an unrecorded owner/SKU.
        if event_type not in SUCCESSFUL_CHECKOUT_EVENTS:
            return False
        if (stripe_value(stripe_session, "payment_status") != "paid"
            or stripe_value(stripe_session, "status") != "complete"
            or stripe_value(stripe_session, "mode") != "payment"
            or stripe_value(stripe_session, "currency") != "usd"
            or stripe_value(stripe_session, "amount_total") != transaction.get("amount_total")
            or metadata != transaction.get("metadata")):
            return False
        selected = parse_svg_product_ids(metadata.get("selected_product_ids"))
        if (not selected or selected != transaction.get("selected_product_ids")
            or metadata.get("user_id") != transaction.get("user_id")):
            return False
        result = await users_collection.update_one(
            {"_id": ObjectId(transaction["user_id"])},
            {"$addToSet": {"entitlements": {"$each": selected}, "svg_lifetime_entitlements": {"$each": selected}}},
        )
        if not result.matched_count:
            return False
        await payment_transactions_collection.update_one({"_id": transaction["_id"]}, {"$set": {
            "access_active": True, "payment_status": "paid", "status": "complete", "lifetime_granted": True,
        }})
        return True

    product_id = (
        transaction.get("product_id")
        or metadata.get("product_id")
        or "mab_s1"
    )

    billing_mode = (
        transaction.get("billing_mode")
        or metadata.get("billing_mode")
        or "payment"
    )

    if (product_id in MAB_PAYMENT_ENTITLEMENTS and billing_mode == "payment"
        and metadata.get("user_id", transaction["user_id"]) != transaction["user_id"]):
        return False

    payment_status = stripe_value(
        stripe_session,
        "payment_status",
        transaction.get("payment_status", "pending"),
    )

    subscription_id = stripe_id(
        stripe_value(
            stripe_session,
            "subscription",
        )
    )

    customer_id = stripe_id(
        stripe_value(
            stripe_session,
            "customer",
        )
    )

    update_fields = {
        "product_id": product_id,
        "billing_mode": billing_mode,
        "status": stripe_value(
            stripe_session,
            "status",
            transaction.get("status", "open"),
        ),
        "payment_status": payment_status,
        "amount_total": stripe_value(
            stripe_session,
            "amount_total",
        ),
        "currency": stripe_value(
            stripe_session,
            "currency",
            transaction.get("currency"),
        ),
        "customer_id": customer_id,
        "subscription_id": subscription_id,
        "metadata": metadata,
        "updated_at": datetime.now(
            timezone.utc
        ).isoformat(),
    }

    if event_type:
        update_fields["last_event_type"] = event_type

    await payment_transactions_collection.update_one(
        {
            "session_id": session_id,
        },
        {
            "$set": update_fields,
        },
    )

    if (
        payment_status in SETTLED_PAYMENT_STATUSES
        and has_all_products_lifetime_promotion(stripe_session)
    ):
        now_iso = datetime.now(timezone.utc).isoformat()
        gift_result = await payment_transactions_collection.update_one(
            {
                "session_id": session_id,
                "all_products_lifetime_granted": {"$ne": True},
            },
            {
                "$set": {
                    "all_products_lifetime_granted": True,
                    "access_active": True,
                    "all_products_lifetime_granted_at": now_iso,
                    "updated_at": now_iso,
                }
            },
        )
        if gift_result.modified_count:
            await grant_product_entitlement(
                transaction["user_id"],
                ALL_PRODUCTS_LIFETIME_ENTITLEMENT,
            )

    if (
        product_id in MAB_PAYMENT_ENTITLEMENTS
        and billing_mode == "payment"
        and event_type != "checkout.session.async_payment_failed"
        and payment_status in SETTLED_PAYMENT_STATUSES
    ):
        return await apply_premium_upgrade(
            session_id,
            transaction["user_id"],
            stripe_session,
        )

    if product_id in {"mab_s1", "pathseal"} and subscription_id:
        configure_stripe()

        try:
            subscription = stripe.Subscription.retrieve(
                subscription_id
            )
        except stripe.error.StripeError as exc:
            logger.warning(
                "Unable to retrieve product subscription %s: %s",
                subscription_id,
                str(exc),
            )
            return False

        subscription_synced = await sync_product_subscription(
            subscription,
            event_type=event_type,
        )

        if (
            product_id == "pathseal"
            and subscription_synced
            and payment_status in SETTLED_PAYMENT_STATUSES
            and event_type in SUCCESSFUL_CHECKOUT_EVENTS
        ):
            refreshed_transaction = (
                await payment_transactions_collection.find_one(
                    {"session_id": session_id}
                )
            )
            if refreshed_transaction:
                await track_pathseal_payment_completed(
                    refreshed_transaction
                )

        return subscription_synced

    return True


# --------------------- AUTH ENDPOINTS ---------------------


@api_router.post("/auth/register", response_model=TokenResponse)
async def register(user_data: UserCreate):
    """Register a new user"""
    # Check if user already exists
    existing_user = await users_collection.find_one({"email": user_data.email})
    if existing_user:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Email already registered"
        )

    # Check if username is taken
    existing_username = await users_collection.find_one(
        {"username": user_data.username}
    )
    if existing_username:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Username already taken"
        )

    # Create new user
    hashed_password = get_password_hash(user_data.password)
    user_doc = {
        "email": user_data.email,
        "username": user_data.username,
        "password": hashed_password,
        "is_premium": False,
        "created_at": datetime.utcnow(),
        "entitlements": [],
    }

    result = await users_collection.insert_one(user_doc)
    user_id = str(result.inserted_id)

    user_doc["_id"] = result.inserted_id

    access_token = build_access_token_for_user(
    user_id,
    user_doc,
    )

    user_response = build_user_response(
    user_doc,
    user_id,
    )

    return TokenResponse(
    access_token=access_token,
    token_type="bearer",
    user=user_response,
    )   


@api_router.post("/auth/login", response_model=TokenResponse)
async def login(credentials: UserLogin):
    """Login user"""
    # Find user by email
    user = await users_collection.find_one({"email": credentials.email})

    if not user or not verify_password(credentials.password, user["password"]):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect email or password",
        )

    user_id = str(user["_id"])

    access_token = build_access_token_for_user(
    user_id,
    user,
    )

    user_response = build_user_response(user)

    return TokenResponse(
    access_token=access_token,
    token_type="bearer",
    user=user_response,
    )


@api_router.get("/auth/me", response_model=UserResponse)
async def get_current_user_info(current_user: dict = Depends(get_current_user)):
    """Get current user information"""
    user = await users_collection.find_one({"_id": ObjectId(current_user["user_id"])})

    if not user:
        raise HTTPException(status_code=404, detail="User not found")

    active = await resolve_individual_access(users_collection.database.individual_purchases, user)
    if not active:
        user["entitlements"] = [item for item in user.get("entitlements", []) if item not in {"mab_s1", "mab_s1.5"}]
    elif not user.get("is_premium"):
        user["entitlements"] = list(set(user.get("entitlements", [])) | {"mab_s1"})
    user["is_premium"] = active
    return build_user_response(user)



# --------------------- PREMIUM ENDPOINTS ---------------------



@api_router.post("/premium/activate")
async def activate_premium(
    request: RedeemActivationRequest,
    current_user: dict = Depends(get_current_user),
):
    code = request.code.strip().upper()
    user_id = current_user["user_id"]

    if not validate_activation_code(code):
        raise HTTPException(
            status_code=400,
            detail="Invalid activation code.",
        )

    code_hash = hash_activation_code(code)

    redemption = await get_pending_redemption(
        activation_codes_collection, code, user_id
    )

    if redemption is None:
        redemption = await redeem_activation_code(
            activation_codes_collection, code, user_id
        )

    if redemption is None:
        raise HTTPException(
            status_code=400,
            detail="Code is invalid, already used, or unavailable.",
        )
    identity = redemption.get("shopify_license_key")
    if identity:
        ledger = users_collection.database.individual_purchases
        if not await remember_legacy_projection(users_collection, user_id):
            raise HTTPException(status_code=404, detail="User not found.")
        if not await record_grant(ledger, "shopify", identity, user_id, code_hash):
            raise HTTPException(status_code=409, detail="Purchase attribution needs review.")
        grant = await ledger.find_one({"_id": purchase_key("shopify", identity)})
        if is_refunded(grant):
            raise HTTPException(status_code=409, detail="This purchase was refunded.")
    else:
        await users_collection.update_one(
            {"_id": ObjectId(user_id)}, {"$set": {"individual_legacy_access": True}},
        )
    if redemption.get("entitlement_status") == "complete":
        user = await users_collection.find_one(
            {"_id": ObjectId(user_id)}
        )
        if user and "mab_s1" in (user.get("entitlements") or []):
            return {
                "success": True,
                "product_id": "mab_s1",
                "message": "Your M.A.B. S1 license is already active.",
            }


    await grant_product_entitlement(user_id, "mab_s1")

    completed = await mark_activation_complete(
        activation_codes_collection, code_hash, user_id
    )

    if not completed:
        raise HTTPException(
            status_code=503,
            detail="License granted, but confirmation is pending. Please retry.",
        )

    return {
        "success": True,
        "product_id": "mab_s1",
        "message": "M.A.B. S1 license activated successfully.",
    }

@api_router.post("/svg/activate")
async def activate_svg_lifetime(
    request: RedeemActivationRequest,
    current_user: dict = Depends(get_current_user),
):
    """Redeem a Shopify-issued SVG lifetime code for exactly its listed tools."""
    code = request.code.strip().upper()
    if not validate_svg_code(code):
        raise HTTPException(status_code=400, detail="Invalid SVG activation code.")
    user_id = current_user["user_id"]
    record = await get_svg_redemption_for_user(
        activation_codes_collection, code, user_id
    )
    if record is None:
        record = await redeem_svg_code(
            activation_codes_collection, code, user_id
        )
    if record is None:
        raise HTTPException(
            status_code=400, detail="SVG code is invalid, used, or unavailable."
        )
    grants = record.get("entitlement_ids") or []
    if (not grants or len(set(grants)) != len(grants)
        or any(tool not in SVG_TOOL_CATALOG for tool in grants)):
        raise HTTPException(
            status_code=503, detail="SVG license configuration requires review."
        )
    if (record.get("commerce_review_required") and
            record.get("entitlement_status") != "complete"):
        raise HTTPException(
            status_code=409, detail="Order requires commerce review."
        )
    result = await users_collection.update_one(
        {"_id": ObjectId(user_id)},
        {"$addToSet": {
            "entitlements": {"$each": grants},
            "svg_lifetime_entitlements": {"$each": grants},
        }},
    )
    if not result.matched_count:
        raise HTTPException(status_code=404, detail="Account not found.")
    if not await mark_activation_complete(
        activation_codes_collection, hash_activation_code(code), user_id
    ):
        raise HTTPException(
            status_code=503, detail="Activation confirmation pending; retry."
        )
    return {
        "success": True,
        "entitlements": grants,
        "message": "SVG Micro Eco lifetime access activated.",
    }


@api_router.get("/payments/packages", response_model=List[PaymentPackageResponse])
async def get_payment_packages():
    return [PaymentPackageResponse(**package) for package in PREMIUM_PACKAGES.values()]


@api_router.post(
    "/payments/svg-subscription/quote",
    response_model=SvgSubscriptionQuoteResponse,
)
async def get_svg_subscription_quote(
    quote_request: SvgSubscriptionQuoteRequest,
):
    try:
        return quote_svg_subscription(
            quote_request.selected_product_ids
        )
    except SvgSubscriptionSelectionError as exc:
        raise HTTPException(
            status_code=400,
            detail=str(exc),
        ) from exc


@api_router.post(
    "/payments/svg-subscription/checkout/session",
    response_model=CreateCheckoutSessionResponse,
)
async def create_svg_subscription_checkout_session(
    checkout_request: CreateSvgSubscriptionCheckoutRequest,
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    if os.environ.get("SVG_SUBSCRIPTION_CHECKOUT_ENABLED") != "1":
        raise HTTPException(
            status_code=503,
            detail="SVG lifetime checkout is not enabled",
        )

    origin_url = validate_origin_url(checkout_request.origin_url)
    success_url, cancel_url = build_checkout_return_urls(
        origin_url,
        "svg_micro_eco_lifetime",
    )
    configuration = {
        environment_name: os.environ.get(environment_name, SVG_PRICE_IDS[pid])
        for pid, environment_name in SVG_TOOL_PRICE_ENV.items()
    }
    integration_identifier = os.environ.get(
        "STRIPE_SVG_INTEGRATION_IDENTIFIER",
        "",
    ).strip()
    if not integration_identifier:
        raise HTTPException(
            status_code=503,
            detail="SVG lifetime checkout is not configured",
        )

    try:
        plan = build_svg_checkout_plan(
            checkout_request.selected_product_ids,
            configuration,
        )
        parameters = build_svg_checkout_session_parameters(
            plan,
            current_user["user_id"],
            current_user["email"],
            success_url,
            cancel_url,
            integration_identifier,
        )
    except SvgSubscriptionSelectionError as exc:
        raise HTTPException(
            status_code=400,
            detail=str(exc),
        ) from exc

    if not STRIPE_API_KEY:
        raise HTTPException(status_code=500, detail="Stripe API key is not configured")
    stripe_client = stripe.StripeClient(STRIPE_API_KEY)
    try:
        session = stripe_client.v1.checkout.sessions.create(parameters)
    except stripe.error.StripeError as exc:
        raise HTTPException(
            status_code=502,
            detail="Unable to create SVG lifetime checkout session",
        ) from exc

    now_iso = datetime.now(timezone.utc).isoformat()
    quote = plan["quote"]
    transaction_doc = {
        "session_id": session.id,
        "payment_id": session.id,
        "user_id": current_user["user_id"],
        "email": current_user["email"],
        "package_id": "svg_micro_eco_lifetime",
        "product_id": "svg_micro_eco_lifetime",
        "selected_product_ids": quote["selected_product_ids"],
        "billing_mode": "payment",
        "interval": None,
        "customer_id": None,
        "subscription_id": None,
        "subscription_status": None,
        "access_active": False,
        "amount": quote["total_cents"] / 100,
        "amount_total": quote["total_cents"],
        "currency": quote["currency"],
        "metadata": parameters["metadata"],
        "status": "open",
        "payment_status": "pending",
        "created_at": now_iso,
        "updated_at": now_iso,
    }
    await payment_transactions_collection.insert_one(transaction_doc)

    return CreateCheckoutSessionResponse(
        url=session.url,
        session_id=session.id,
    )



@api_router.post(
    "/payments/checkout/session",
    response_model=CreateCheckoutSessionResponse,
)
async def create_checkout_session(
    checkout_request: CreateCheckoutSessionRequest,
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    package = PREMIUM_PACKAGES.get(checkout_request.package_id)

    if not package:
        raise HTTPException(
            status_code=400,
            detail="Invalid package selected",
        )

    origin_url = validate_origin_url(checkout_request.origin_url)
    success_url, cancel_url = build_checkout_return_urls(
    origin_url,
    package["product_id"],
)
    configure_stripe()

    attribution = normalize_checkout_attribution(
        {
            "visitor_id": checkout_request.visitor_id,
            "source": checkout_request.source,
            "medium": checkout_request.medium,
            "campaign": checkout_request.campaign,
        }
    )

    metadata = {
        "user_id": current_user["user_id"],
        "user_email": current_user["email"],
        "package_id": package["package_id"],
        "product_id": package["product_id"],
        "billing_mode": package["billing_mode"],
        "interval": package["interval"] or "",
        "upgrade_type": "premium",
        **attribution_metadata(attribution),
    }
    price_data = {
        "currency": package["currency"].lower(),
        "product_data": {
            "name": package["name"],
            "description": package["description"],
        },
        "unit_amount": int(
            round(float(package["amount"]) * 100)
        ),
    }

    if package["billing_mode"] == "subscription":
        price_data["recurring"] = {
            "interval": package["interval"],
            "interval_count": 1,
        }
    billing_data = {}

    if package["billing_mode"] == "subscription":
        billing_data["subscription_data"] = {
            "metadata": metadata,
        }
    else:
        billing_data["payment_intent_data"] = {
            "metadata": metadata,
        }

    session = stripe.checkout.Session.create(
        allow_promotion_codes=True,

       
        
        mode=package["billing_mode"],
        line_items=[
            {
                "price_data": price_data,
                "quantity": 1,
            }
        ],
        success_url=success_url,
        cancel_url=cancel_url,
        metadata=metadata,
        **billing_data,
    )

    now_iso = datetime.now(timezone.utc).isoformat()

    transaction_doc = {
        "session_id": session.id,
        "payment_id": session.id,
        "user_id": current_user["user_id"],
        "email": current_user["email"],
        "package_id": package["package_id"],
        "product_id": package["product_id"],
        "billing_mode": package["billing_mode"],
        "interval": package["interval"],
        "customer_id": None,
        "subscription_id": None,
        "subscription_status": None,
        "access_active": False,
        "amount": package["amount"],
        "currency": package["currency"],
        "metadata": metadata,
        "attribution": attribution,
        "status": "open",
        "payment_status": "pending",
        "processed_upgrade": False,
        "individual_purchase_schema": 1,
        "created_at": now_iso,
        "updated_at": now_iso,
    }

    await payment_transactions_collection.insert_one(transaction_doc)

    return CreateCheckoutSessionResponse(
        url=session.url,
        session_id=session.id,
    )


@api_router.get(
    "/payments/checkout/status/{session_id}",
    response_model=PaymentStatusResponse,
)
async def get_checkout_status(
    session_id: str,
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    transaction = await payment_transactions_collection.find_one(
        {
            "session_id": session_id,
            "user_id": current_user["user_id"],
        },
        {"_id": 0},
    )

    if not transaction:
        raise HTTPException(
            status_code=404,
            detail="Payment session not found",
        )

    try:
        configure_stripe()
        stripe_session = stripe.checkout.Session.retrieve(
            session_id,
            expand=["discounts"],
        )
    except stripe.error.StripeError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Unable to retrieve Stripe checkout session: {str(exc)}",
        )

    await process_checkout_session(
        stripe_session
    )
    transaction = await payment_transactions_collection.find_one(
        {
            "session_id": session_id,
            "user_id": current_user["user_id"],
        },
        {"_id": 0},
    ) 

    user_doc = await users_collection.find_one(
        {"_id": ObjectId(current_user["user_id"])},
        {
            "_id": 0,
            "is_premium": 1,
            "entitlements": 1,
        },
    )
    amount_total = stripe_value(
        stripe_session,
        "amount_total",
    )

    if amount_total is None:
        amount_total = int(
            round(float(transaction["amount"]) * 100)
        ) 

    return PaymentStatusResponse(
    session_id=session_id,
    package_id=transaction["package_id"],
    product_id=transaction.get(
        "product_id",
        "",
    ),
    status=stripe_value(
        stripe_session,
        "status",
        transaction.get("status", "open"),
    ),
    payment_status=stripe_value(
        stripe_session,
        "payment_status",
        transaction.get("payment_status", "pending"),
    ),
    amount_total=amount_total,
    currency=stripe_value(
        stripe_session,
        "currency",
        transaction.get("currency", "usd"),
    ),
    is_premium=bool(
        user_doc and user_doc.get("is_premium")
    ),
    entitlements=get_user_entitlements(
        user_doc or {}
    ),
    subscription_status=transaction.get(
        "subscription_status"
    ),
)


@api_router.post("/webhook/stripe")
async def stripe_webhook(request: Request):
    webhook_secret = os.environ.get("STRIPE_WEBHOOK_SECRET")

    if not webhook_secret:
        raise HTTPException(
            status_code=500,
            detail="Stripe webhook secret is not configured",
        )

    body = await request.body()
    signature = request.headers.get("Stripe-Signature")

    if not signature:
        raise HTTPException(
            status_code=400,
            detail="Missing Stripe-Signature header",
        )

    try:
        event = stripe.Webhook.construct_event(
            payload=body,
            sig_header=signature,
            secret=webhook_secret,
        )
    except ValueError:
        raise HTTPException(
            status_code=400,
            detail="Invalid webhook payload",
        )
    except stripe.error.SignatureVerificationError:
        raise HTTPException(
            status_code=400,
            detail="Invalid Stripe webhook signature",
        )

    event_type = event["type"]
    stripe_object = event["data"]["object"]

    checkout_events = {
        "checkout.session.completed",
        "checkout.session.async_payment_succeeded",
        "checkout.session.async_payment_failed",
    }

    subscription_events = {
        "customer.subscription.created",
        "customer.subscription.updated",
        "customer.subscription.deleted",
        "customer.subscription.paused",
        "customer.subscription.resumed",
    }

    if event_type in checkout_events:
        await process_checkout_session(
            stripe_object,
            event_type=event_type,
        )

    elif event_type == "charge.refunded":
        intent = stripe_id(stripe_value(stripe_object, "payment_intent"))
        amount = stripe_value(stripe_object, "amount")
        if (isinstance(intent, str) and intent.startswith("pi_") and type(amount) is int and amount > 0
                and stripe_value(stripe_object, "amount_refunded") == amount
                and stripe_value(stripe_object, "refunded") is True
                and stripe_value(stripe_object, "paid") is True
                and stripe_value(stripe_object, "currency") == "usd"):
            receipt = stripe_id(stripe_object)
            if isinstance(receipt, str) and receipt.startswith("ch_"):
                await record_refund(users_collection.database.individual_purchases, "stripe", intent, receipt, amount)
    elif event_type in subscription_events:
        await sync_product_subscription(
            stripe_object,
            event_type=event_type,
        )

    return {"received": True}


# --------------------- HEALTH CHECK ---------------------


@api_router.post("/analytics/pathseal/events", status_code=202)
async def relay_pathseal_event(event: dict):
    payload = build_signaldrift_event("pathseal", event)
    await forward_signaldrift_event(payload)
    return {"accepted": True}



@api_router.get("/health")
async def health_check():
    """Liveness probe: confirms that the API process can answer."""
    return {"status": "healthy", "timestamp": datetime.utcnow()}


@api_router.get("/ready")
async def readiness_check():
    """Readiness probe: verifies required configuration and MongoDB."""
    report = await build_readiness_report(client)
    status_code = 200 if report["ready"] else 503
    return JSONResponse(status_code=status_code, content=report)


# Include the router in the main app
register_password_reset_routes(api_router, lambda: (users_collection, password_reset_limits))
register_classroom_routes(api_router, db.classroom_licenses)
register_classroom_shopify_routes(
    api_router, db.classroom_purchases, db.classroom_licenses,
    verified_shopify_webhook, send_classroom_purchase_email,
)
app.include_router(api_router)

app.add_middleware(
    CORSMiddleware,
    allow_credentials=True,
    allow_origins=[
        "http://localhost:8081",
        "https://mytonite86-coder.github.io",
    ],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("startup")
async def initialize_license_indexes():
    """Create the uniqueness boundaries required for safe license handling."""
    await ensure_activation_indexes(activation_codes_collection)
    await ensure_shopify_order_state_indexes(shopify_order_states_collection)
    await ensure_fulfillment_indexes(shopify_fulfillments_collection)


@app.on_event("startup")
async def initialize_classroom_indexes():
    await db.classroom_licenses.create_index("code_hash", unique=True)


@app.on_event("startup")
async def initialize_password_reset_indexes():
    await users_collection.create_index("password_reset.digest", sparse=True)
    await password_reset_limits.create_index("expires_at", expireAfterSeconds=0)


@app.on_event("shutdown")
async def shutdown_db_client():
    client.close()
