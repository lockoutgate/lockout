from unittest import TestCase
from unittest.mock import patch

from lockout_guard import CHAIN_ID, DELEGATE, FACTORY, LENS, Lockout, LockoutError
from lockout_guard import _abi, _grant, _read
from lockout_guard._checks import EMPTY, ZERO, decimal, quantity
from lockout_guard._rpc import parse_json
from lockout_guard._tools import definitions, invoke

ACCOUNT = "0x" + "1" * 40
GRANT = "0x" + "a" * 64


class GuardTests(TestCase):
    def setUp(self):
        self.client = Lockout(ACCOUNT, local_port=8545)

    def test_binding(self):
        self.assertEqual(CHAIN_ID, 4663)
        self.assertFalse(self.client.execution_enabled)
        for value in (FACTORY, LENS, DELEGATE, ZERO, "owner", {}, None):
            self.assertRaises(LockoutError, Lockout, value)
        for port in (0, 65536, 1.5, True, "8545"):
            self.assertRaises(LockoutError, Lockout, ACCOUNT, local_port=port)
        for arg in ({"rpc": "remote"}, {"executor": 1}, {"key_file": "x"}, {"data": "0x"}):
            self.assertRaises(LockoutError, Lockout, ACCOUNT, **arg)

    def test_integer_precision(self):
        for bits in (64, 256):
            bound = 1 << bits
            self.assertEqual(decimal(str(bound - 1), bits), bound - 1)
            self.assertRaises(LockoutError, decimal, str(bound), bits)
        for value in ("0", "01", " 1", "1\n", "1.0", "1e6", "０", -1, 0, True, "18446744073709551616"):
            self.assertRaises(LockoutError, self.client.scoped_buy_status, value)
        for value in ("0x00", "0x01", "-1", 1, "0x" + "f" * 65):
            self.assertRaises(LockoutError, quantity, value)

    def test_ticker_and_amounts(self):
        self.assertEqual(_read.buy_input("Ab.C", "1000000", "1", None)[0], "AB.C")
        for value in ("0xabc", "0XAA", ACCOUNT, " ABC", "AB C", "AB\n", "ＡBC", "AА", "A" * 33):
            self.assertRaises(LockoutError, self.client.preview_buy, value, "1", "1")
        for value in (None, 1, False, 1.5, "1.", "01", "1e-6", "-0"):
            self.assertRaises(LockoutError, self.client.preview_buy, "ABC", value, "1")
            self.assertRaises(LockoutError, self.client.preview_buy, "ABC", "1", value)
        self.assertEqual(len(_abi.BUY_ERRORS) - 1, 21)
        self.assertEqual(_abi.BUY_ERRORS[5], ["MarkUnavailable", "UnpricedHolding"])

    def test_grant_choice(self):
        data = _grant.order_data(ACCOUNT, (str((1 << 64) - 1), GRANT, "2"))
        self.assertEqual(len(data), 2 + 132 * 2)
        for value in ("3", "-1", " 1", "00", None, True, 1.0, 0):
            self.assertRaises(LockoutError, self.client.scoped_buy_preview, "1", GRANT, value)
        self.assertRaises(LockoutError, self.client.scoped_buy_preview, "1", EMPTY, "1")
        self.assertRaises(LockoutError, parse_json, r'{"choice":"0","\u0063hoice":"1"}')

    def test_read_only(self):
        self.assertRaises(LockoutError, self.client.execute_scoped_buy, "unused")
        self.assertRaises(LockoutError, self.client.confirm_scoped_buy, GRANT)
        self.assertRaises(LockoutError, self.client.account_state, account=ACCOUNT)
        for name, _, params in definitions(self.client):
            self.assertNotEqual(name, "lockout_execute_scoped_buy")
            args = {p["key"]: None for p in params}
            self.assertIn("error", parse_json(invoke(self.client, name, {**args, "account": ACCOUNT})))

    def test_transport_failure_has_no_cause(self):
        with patch("lockout_guard._rpc._post", side_effect=ValueError("private diagnostic")):
            with self.assertRaises(LockoutError) as fault:
                self.client.markets()
        self.assertIsNone(fault.exception.__cause__)
        self.assertIsNone(fault.exception.__context__)
        self.assertEqual(fault.exception.code, "RPC")
        self.assertNotIn("diagnostic", repr(fault.exception))
