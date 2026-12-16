"""Numbered classroom seats in a separate entitlement collection."""
import hashlib
import hmac
import re
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from pydantic import BaseModel, Field, StrictInt
from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError

from activation_codes import decrypt_delivery_code, encrypt_delivery_code, hash_activation_code
from auth import JWT_SECRET

MAX_SEATS = 10_000
LEASE = timedelta(seconds=120)
CHALLENGE_AGE = 600
CODE = re.compile(r"MABC-[0-9A-F]{32}")
KEY = re.compile(r"([0-9a-f]{64})\.([1-9][0-9]{0,4})\.([0-9]{1,12})\.([0-9]{1,16})\.([0-9a-f]{64})\.([0-9a-f]{64})")


def now():
    # MongoDB's default UTC datetime codec is timezone-naive.
    return datetime.now(timezone.utc).replace(tzinfo=None)


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def sign(value: str) -> str:
    return hmac.new(JWT_SECRET.encode(), f"mab-classroom-v1:{value}".encode(), "sha256").hexdigest()


def valid_license(at):
    return {"$or": [{"expires_at": None}, {"expires_at": {"$gt": at}}]}


def validate_capacity(count: int):
    if type(count) is not int or not 1 <= count <= MAX_SEATS:
        raise ValueError(f"Seat capacity must be between 1 and {MAX_SEATS}.")


async def issue_classroom_license(collection, purchase_id: str, capacity: int, *, pilot_expires_at=None):
    """Trusted fulfillment entry point. A retry returns the same delivery code."""
    validate_capacity(capacity)
    if not purchase_id or not purchase_id.strip():
        raise ValueError("A stable purchase or pilot reference is required.")
    if pilot_expires_at is not None:
        if pilot_expires_at.tzinfo is None:
            raise ValueError("Pilot expiry requires a timezone.")
        pilot_expires_at = pilot_expires_at.astimezone(timezone.utc).replace(tzinfo=None)
        pilot_expires_at = pilot_expires_at.replace(microsecond=pilot_expires_at.microsecond // 1000 * 1000)
    license_id = digest(purchase_id.strip())
    existing = await collection.find_one({"_id": license_id})
    if existing is None:
        if pilot_expires_at is not None and pilot_expires_at <= now():
            raise ValueError("Pilot expiry must be in the future.")
        code = f"MABC-{secrets.token_hex(16).upper()}"
        try:
            await collection.insert_one({
                "_id": license_id, "code_hash": hash_activation_code(code),
                "delivery_code": encrypt_delivery_code(code), "purchased_capacity": capacity,
                "capacity": capacity, "expires_at": pilot_expires_at, "seats": {}, "expansions": {},
            })
            return code
        except DuplicateKeyError:
            existing = await collection.find_one({"_id": license_id})
            if existing is None:
                raise
    if existing["purchased_capacity"] != capacity or existing["expires_at"] != pilot_expires_at:
        raise ValueError("The existing license has different purchase terms.")
    return decrypt_delivery_code(existing["delivery_code"])


async def add_classroom_seats(collection, purchase_id: str, expansion_id: str, count: int):
    """Apply an additional paid allocation once, without rewriting any seats."""
    validate_capacity(count)
    if not purchase_id.strip() or not expansion_id.strip():
        raise ValueError("Purchase and expansion references are required.")
    license_id = digest(purchase_id.strip())
    marker = f"expansions.{digest(expansion_id.strip())}"
    updated = await collection.find_one_and_update(
        {"_id": license_id, "expires_at": None, marker: {"$exists": False},
         "capacity": {"$lte": MAX_SEATS - count}},
        {"$inc": {"capacity": count}, "$set": {marker: count}},
        projection={"capacity": 1}, return_document=ReturnDocument.AFTER,
    )
    if updated:
        return updated["capacity"]
    existing = await collection.find_one({"_id": license_id})
    if existing and existing["expansions"].get(digest(expansion_id.strip())) == count:
        return existing["capacity"]
    raise ValueError("Expansion conflicts with the license, purchased terms, or capacity limit.")


class SeatRequest(BaseModel):
    code: str = Field(max_length=64)
    seat: StrictInt


class SessionRequest(BaseModel):
    key: str = Field(max_length=256)


class ActivateRequest(SessionRequest):
    code: str = Field(max_length=64)


def code_hash(code):
    if not CODE.fullmatch(code.strip().upper()):
        raise HTTPException(401, "Classroom code or seat is unavailable.")
    return hash_activation_code(code)


def read_key(key):
    matched = KEY.fullmatch(key)
    if matched is None or not hmac.compare_digest(sign(key.rsplit(".", 1)[0]), matched[6]):
        raise HTTPException(401, "Invalid classroom session.")
    return matched[1], int(matched[2]), int(matched[3]), int(matched[4])


def session_result(license_doc, seat):
    expires = license_doc["seats"][str(seat)]["until"]
    if license_doc["expires_at"] is not None:
        expires = min(expires, license_doc["expires_at"])
    return {"seat": seat, "capacity": license_doc["capacity"],
            "valid_until": expires.replace(tzinfo=timezone.utc).isoformat()}


def register_classroom_routes(router, collection):
    @router.post("/classroom/challenge")
    async def classroom_challenge(request: SeatRequest):
        if not 1 <= request.seat <= MAX_SEATS:
            raise HTTPException(401, "Classroom code or seat is unavailable.")
        license_doc = await collection.find_one(
            {"code_hash": code_hash(request.code), "capacity": {"$gte": request.seat}, **valid_license(now())},
            {"_id": 1, f"seats.{request.seat}.epoch": 1},
        )
        if not license_doc:
            raise HTTPException(401, "Classroom code or seat is unavailable.")
        issued = int(now().replace(tzinfo=timezone.utc).timestamp())
        epoch = license_doc.get("seats", {}).get(str(request.seat), {}).get("epoch", 0)
        payload = f"{license_doc['_id']}.{request.seat}.{issued}.{epoch}.{secrets.token_hex(32)}"
        return {"key": f"{payload}.{sign(payload)}"}

    @router.post("/classroom/activate")
    async def classroom_activate(request: ActivateRequest):
        license_id, seat, issued, epoch = read_key(request.key)
        at = now()
        if int(at.replace(tzinfo=timezone.utc).timestamp()) - issued > CHALLENGE_AGE:
            raise HTTPException(401, "Classroom activation attempt expired. Start again.")
        path = f"seats.{seat}"
        holder = digest(request.key)
        # A challenge binds to the seat's generation. The winner advances it
        # so even a delayed activation retry cannot reclaim a signed-out seat.
        generation = {f"{path}.epoch": epoch} if epoch else {f"{path}.epoch": {"$exists": False}}
        license_doc = await collection.find_one_and_update(
            {"_id": license_id, "code_hash": code_hash(request.code), "capacity": {"$gte": seat},
             "$and": [valid_license(at), {"$or": [
                 {f"{path}.holder": holder, f"{path}.until": {"$gt": at}},
                 {**generation, "$or": [
                     {f"{path}.holder": {"$exists": False}}, {f"{path}.until": {"$lte": at}},
                 ]},
             ]}]},
            {"$set": {f"{path}.holder": holder},
             "$max": {f"{path}.epoch": epoch + 1, f"{path}.until": at + LEASE}},
            projection={"capacity": 1, "expires_at": 1, path: 1}, return_document=ReturnDocument.AFTER,
        )
        if license_doc is None:
            raise HTTPException(409, "Seat is in use or the classroom license is unavailable.")
        return session_result(license_doc, seat)

    @router.post("/classroom/validate")
    async def classroom_validate(request: SessionRequest):
        license_id, seat, _, _ = read_key(request.key)
        at = now()
        path = f"seats.{seat}"
        license_doc = await collection.find_one_and_update(
            {"_id": license_id, "capacity": {"$gte": seat}, f"{path}.holder": digest(request.key),
             f"{path}.until": {"$gt": at}, **valid_license(at)},
            {"$max": {f"{path}.until": at + LEASE}},
            projection={"capacity": 1, "expires_at": 1, path: 1}, return_document=ReturnDocument.AFTER,
        )
        if license_doc is None:
            raise HTTPException(401, "Classroom seat expired or was released.")
        return session_result(license_doc, seat)

    @router.post("/classroom/release")
    async def classroom_release(request: SessionRequest):
        license_id, seat, _, _ = read_key(request.key)
        path = f"seats.{seat}"
        await collection.update_one(
            {"_id": license_id, f"{path}.holder": digest(request.key)}, {"$unset": {f"{path}.holder": "", f"{path}.until": ""}},
        )
        return {"released": True}
