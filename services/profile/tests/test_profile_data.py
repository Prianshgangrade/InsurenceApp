"""PRF-003 (save / read masked / validation / isolation) and PRF-004 (encryption at rest)."""

import hashlib
import sqlite3
from datetime import UTC, datetime
from typing import Any

import pytest
from cryptography.fernet import Fernet, InvalidToken

from app.domain.crypto import PiiCrypto
from app.domain.masking import mask_address, mask_dob, mask_email, mask_name, mask_pan, mask_phone
from tests.conftest import ADMIN, ALICE, BOB, HIDDEN, KEY, MASKED, NEEDLES, OTHER_KEY, PROFILE, Env, save


def test_PRF_003_save_read_masked_validation_and_isolation(env: Env):
    c = env.client
    assert c.get("/profile", headers=ALICE).status_code == 404  # nothing saved yet
    assert c.get("/profile", headers=ALICE).json()["error"]["code"] == "NOT_FOUND"

    created = save(env)
    assert created.status_code == 201
    body = created.json()
    assert set(body) == {"user_id", *PROFILE, "created_at", "updated_at"}
    assert {k: v for k, v in body.items() if k in PROFILE} == MASKED  # exactly the masking vectors of 04 §8
    assert body["user_id"] == ALICE["X-User-Id"] and body["created_at"] == "2026-12-02T10:00:00.000Z"
    assert c.get("/profile", headers=ALICE).json() == body  # reading gives the same masked view
    assert not any(needle in created.text for needle in HIDDEN)  # no plaintext in the response

    replaced = save(env, full_name="Alice Q Sharma", pan=None, aadhaar_last4=None)
    assert replaced.status_code == 200  # 200 on replace
    assert replaced.json()["full_name"] == "A**** Q S*****"
    assert replaced.json()["pan"] is None and replaced.json()["aadhaar_last4"] is None  # nulls are allowed

    # masking functions (pure): the contract examples plus short values
    assert (mask_name("Alice Sharma"), mask_dob("1990-05-17"), mask_phone("9876543210")) == (
        "A**** S*****",
        "1990-**-**",
        "******3210",
    )
    assert (mask_email("alice@example.com"), mask_pan("ABCDE1234F")) == ("a***@example.com", "ABCDE****F")
    assert mask_address({"line1": "12 MG Road", "city": "C", "state": "S", "pincode": "560001"})["line1"] == "12 ***"
    assert mask_name("A B") == "A B" and mask_email("x@y.io") == "x***@y.io"

    # validation matrix: 422 VALIDATION_ERROR, details name the field and rule - never the submitted value
    def invalid(expected_field: str, **overrides: Any) -> None:
        payload = {**PROFILE, **overrides}
        response = c.put("/profile", json=payload, headers=ALICE)
        assert response.status_code == 422, (expected_field, response.text)
        error = response.json()["error"]
        assert error["code"] == "VALIDATION_ERROR" and expected_field in {d["field"] for d in error["details"]}
        for value in (overrides.get(expected_field), "123412341234", "BADPAN"):
            if isinstance(value, str) and len(value) > 3:
                assert value not in response.text  # the bad value is never echoed

    invalid("extra", extra="x")
    invalid("phone", phone="12345")
    invalid("phone", phone="5876543210")  # must start with 6-9
    invalid("pan", pan="BADPAN")
    invalid("pan", pan="abcde1234f")  # upper-case only
    invalid("aadhaar_last4", aadhaar_last4="123412341234")  # the full Aadhaar number is never accepted
    invalid("aadhaar_last4", aadhaar_last4="12a4")
    invalid("email", email="not-an-email")
    invalid("full_name", full_name="A")
    invalid("date_of_birth", date_of_birth="1990-02-30")  # not a real date
    invalid("date_of_birth", date_of_birth="17/05/1990")
    invalid("date_of_birth", date_of_birth="2010-01-01")  # age 16
    invalid("date_of_birth", date_of_birth="2008-12-03")  # turns 18 tomorrow
    invalid("date_of_birth", date_of_birth="1900-01-01")  # age 126
    invalid("address.pincode", address={**PROFILE["address"], "pincode": "0123"})
    invalid("address.city", address={**PROFILE["address"], "city": "B"})
    invalid("address.extra", address={**PROFILE["address"], "extra": "x"})
    missing = {k: v for k, v in PROFILE.items() if k != "pan"}
    assert c.put("/profile", json=missing, headers=ALICE).status_code == 422  # pan is required (it may be null)
    assert save(env, date_of_birth="2008-12-02").status_code == 200  # exactly 18 today is fine

    # isolation: a client only ever sees their own profile; ADMIN is not a client
    assert c.get("/profile", headers=BOB).status_code == 404
    save(env, BOB, full_name="Bob Verma", email="bob@example.com")
    assert c.get("/profile", headers=BOB).json()["full_name"] == "B** V****"
    assert c.get("/profile", headers=ALICE).json()["email"] == "a***@example.com"
    for call in (c.get("/profile", headers=ADMIN), c.put("/profile", json=PROFILE, headers=ADMIN)):
        assert call.status_code == 403 and call.json()["error"]["code"] == "FORBIDDEN"


def test_PRF_004_pii_is_encrypted_at_rest_and_indexes_are_keyed(env: Env):
    save(env)
    raw = env.db_path.read_bytes()
    assert not any(needle.encode() in raw for needle in NEEDLES)  # no plaintext PII anywhere in the database file

    with sqlite3.connect(env.db_path) as conn:
        conn.row_factory = sqlite3.Row
        rows = [dict(r) for r in conn.execute("SELECT * FROM profiles")]
        columns = [r[1] for r in conn.execute("PRAGMA table_info(profiles)")]
    assert columns == ["user_id", "data_enc", "email_idx", "phone_idx", "pan_idx", "created_at", "updated_at"]
    (row,) = rows
    token = row["data_enc"].encode()
    assert Fernet(KEY.encode()).decrypt(token) and PiiCrypto(KEY).decrypt(row["data_enc"]) == PROFILE  # right key
    with pytest.raises(InvalidToken):
        Fernet(OTHER_KEY.encode()).decrypt(token)  # a different key cannot read it
    with pytest.raises(InvalidToken):
        PiiCrypto(KEY).decrypt(row["data_enc"][:-4] + "AAAA")  # tampering is detected

    crypto = PiiCrypto(KEY)
    assert row["email_idx"] == crypto.blind_index("email", "alice@example.com")
    for column, plain in (("email_idx", "alice@example.com"), ("phone_idx", "9876543210"), ("pan_idx", "ABCDE1234F")):
        assert len(row[column]) == 64 and row[column] != plain
        assert row[column] != hashlib.sha256(plain.encode()).hexdigest()  # keyed: not a plain hash that can be guessed
        assert row[column] != PiiCrypto(OTHER_KEY).blind_index(column.removesuffix("_idx"), plain)  # key-dependent

    env.clock.now = datetime(2026, 12, 3, 9, 0, 0, tzinfo=UTC)
    assert save(env, full_name="Alice Q Sharma", phone="9123456780").status_code == 200  # re-saving updates in place
    with sqlite3.connect(env.db_path) as conn:
        conn.row_factory = sqlite3.Row
        (updated,) = [dict(r) for r in conn.execute("SELECT * FROM profiles")]
    assert updated["data_enc"] != row["data_enc"] and updated["phone_idx"] != row["phone_idx"]
    assert updated["created_at"] == "2026-12-02T10:00:00.000Z" and updated["updated_at"] == "2026-12-03T09:00:00.000Z"
    assert PiiCrypto(KEY).decrypt(updated["data_enc"])["full_name"] == "Alice Q Sharma"
    assert b"Alice Q Sharma" not in env.db_path.read_bytes()
