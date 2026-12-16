import asyncio
import os
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi import FastAPI
from mongomock_motor import AsyncMongoMockClient
from motor.motor_asyncio import AsyncIOMotorClient

import classroom_licenses as licenses
from activation_codes import validate_activation_code
from auth import decode_token


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def setup(monkeypatch):
    iso_mongo = os.getenv("MAB_TEST_CLASSROOM_MONGO")
    client = AsyncIOMotorClient(iso_mongo) if iso_mongo else AsyncMongoMockClient()
    db = client["mab_classroom_test_" + uuid4().hex]
    collection = db.licenses
    await collection.create_index("code_hash", unique=True)
    current = [datetime(2030, 1, 1)]
    monkeypatch.setattr(licenses, "now", lambda: current[0])
    monkeypatch.setenv("MAB_ACTIVATION_ENCRYPTION_KEY", Fernet.generate_key().decode())
    app = FastAPI()
    licenses.register_classroom_routes(app, collection)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
                                 base_url="http://test") as api:
        yield api, collection, current
    await client.drop_database(db.name)
    client.close()


async def challenge(api, code, seat):
    response = await api.post("/classroom/challenge", json={"code": code, "seat": seat})
    assert response.status_code == 200, response.text
    return response.json()["key"]


async def activate(api, code, key):
    return await api.post("/classroom/activate", json={"code": code, "key": key})


async def action(api, name, key):
    return await api.post("/classroom/" + name, json={"key": key})


@pytest.mark.anyio
async def test_numbered_seats_are_atomic_reusable_and_independent(setup):
    api, db, _ = setup
    issued = await asyncio.gather(*(licenses.issue_classroom_license(db, "school-order", 2) for _ in range(4)))
    assert len(set(issued)) == 1
    code = issued[0]
    assert not validate_activation_code(code)
    assert (await api.post("/classroom/challenge", json={"code": code, "seat": 3})).status_code == 401

    keys = await asyncio.gather(*(challenge(api, code, 1) for _ in range(10)))
    attempts = await asyncio.gather(*(activate(api, code, key) for key in keys))
    assert sorted(r.status_code for r in attempts) == [200] + [409] * 9
    winner = keys[next(i for i, r in enumerate(attempts) if r.status_code == 200)]
    assert decode_token(winner) is None
    assert (await activate(api, code, winner)).status_code == 200

    second = await challenge(api, code, 2)
    assert (await activate(api, code, second)).status_code == 200
    assert (await action(api, "release", winner)).status_code == 200
    assert (await activate(api, code, winner)).status_code == 409
    replacement = await challenge(api, code, 1)
    assert (await activate(api, code, replacement)).status_code == 200
    assert (await action(api, "release", winner)).status_code == 200
    assert (await action(api, "validate", winner)).status_code == 401
    assert (await action(api, "validate", replacement)).status_code == 200
    assert (await action(api, "validate", second)).status_code == 200
    record = await db.find_one({})
    assert set(record["seats"]) == {"1", "2"}
    assert all(set(seat) == {"holder", "until", "epoch"} for seat in record["seats"].values())
    assert code not in repr(record)


@pytest.mark.anyio
async def test_paid_capacity_expands_once_and_license_survives_years(setup):
    api, db, time = setup
    code = await licenses.issue_classroom_license(db, "paid", 1)
    first = await challenge(api, code, 1)
    assert (await activate(api, code, first)).status_code == 200
    assert await asyncio.gather(*(licenses.add_classroom_seats(db, "paid", "extra", 2)
                                  for _ in range(5))) == [3] * 5
    assert (await action(api, "validate", first)).json()["capacity"] == 3
    third = await challenge(api, code, 3)
    assert (await activate(api, code, third)).status_code == 200
    with pytest.raises(ValueError):
        await licenses.add_classroom_seats(db, "paid", "extra", 3)
    time[0] += timedelta(days=3650)
    assert (await action(api, "validate", first)).status_code == 401
    fresh = await challenge(api, code, 1)
    assert (await activate(api, code, fresh)).status_code == 200


@pytest.mark.anyio
async def test_pilot_expires_even_with_a_recent_heartbeat(setup):
    api, db, time = setup
    expiry = (time[0] + timedelta(seconds=10)).replace(tzinfo=timezone.utc)
    code = await licenses.issue_classroom_license(db, "pilot", 1, pilot_expires_at=expiry)
    key = await challenge(api, code, 1)
    result = await activate(api, code, key)
    assert result.json()["valid_until"] == expiry.isoformat()
    time[0] += timedelta(seconds=10)
    assert (await action(api, "validate", key)).status_code == 401
    assert (await activate(api, code, key)).status_code == 409
    assert (await api.post("/classroom/challenge", json={"code": code, "seat": 1})).status_code == 401
    assert (await action(api, "release", key)).status_code == 200


@pytest.mark.anyio
async def test_interrupted_lease_and_forged_or_expired_challenges_fail_closed(setup):
    api, db, time = setup
    code = await licenses.issue_classroom_license(db, "class", 1)
    lost_response = await challenge(api, code, 1)
    assert (await activate(api, code, lost_response)).status_code == 200
    assert (await activate(api, code, lost_response)).status_code == 200
    forged = lost_response[:-1] + ("1" if lost_response[-1] != "1" else "2")
    assert (await action(api, "validate", forged)).status_code == 401
    assert (await action(api, "release", forged)).status_code == 401
    time[0] += licenses.LEASE
    assert (await action(api, "validate", lost_response)).status_code == 401
    fresh = await challenge(api, code, 1)
    assert (await activate(api, code, fresh)).status_code == 200
    assert (await action(api, "release", lost_response)).status_code == 200
    assert (await action(api, "validate", fresh)).status_code == 200
    time[0] += timedelta(seconds=licenses.CHALLENGE_AGE + 1)
    assert (await activate(api, code, lost_response)).status_code == 401
