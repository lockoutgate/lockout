#!/usr/bin/env python3
"""Exercise v2 gate extraction and compare the external interfaces with the original ABIs."""
import copy
import json
import re
import unittest

from generate_v2 import ACCOUNT, LATCH, NAMES, ROOT, ZERO_FILL, artifact, extract


class GateTableTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = (ROOT / ACCOUNT).read_text()
        cls.abi = artifact("LockoutAccountV2")
        cls.table = extract(cls.source, cls.abi)

    def test_table(self):
        for fn, count in (("buy", 21), ("sell", 7)):
            self.assertEqual(self.table[fn + "Count"], count)
            self.assertEqual([r["n"] for r in self.table[fn]], list(range(1, count + 1)))
        self.assertEqual(self.table["ownerSellCount"], 4)
        self.assertEqual([r["sharedWithSell"] for r in self.table["buy"] if r["sharedWithSell"]], [1, 2, 3, 6])
        gate = self.table["buy"][4]
        self.assertEqual((gate["result"], gate["reasonCode"]), ("HALT_LATCHED", 2))
        lines = self.source.splitlines()
        self.assertEqual(lines[gate["line"] - 1].strip(), LATCH)
        self.assertEqual(lines[gate["returnLine"] - 1].strip(), ZERO_FILL)
        self.assertEqual([r["selector"] for r in gate["rejections"]], ["0xf3731d99", "0xb72eb308"])
        for row in gate["rejections"]:
            self.assertIn(row["error"].split("(")[0] + ".selector", lines[row["line"] - 1])
            self.assertEqual(row["result"], "REVERT")

    def test_incomplete_or_duplicate(self):
        for marker in ("@gate buy.05 Mark", "@gate buy.05 Unpriced", "@gate buy.19", "@gate sell.07",
                       "@swap sell", "@latch buy.05"):
            line = next(s for s in self.source.splitlines() if marker in s)
            for replacement in ("", line + "\n" + line):
                with self.subTest(marker=marker, duplicate=bool(replacement)), self.assertRaises(ValueError):
                    extract(self.source.replace(line, replacement), self.abi)

    def test_mismatches(self):
        for old, new in (("MarkUnavailable.selector", "UnpricedHolding.selector"),
                         ("error UnpricedHolding(address", "error UnpricedHolding(bytes32"),
                         ("@gate buy.05 MarkUnavailable", "@gate buy.06 MarkUnavailable"),
                         ("@gate buy.18 FeedRequiredOrStale", "@gate buy.18 AgentNeedsLiveFeed"),
                         ("@gate sell.01 ZeroAmount", "@gate buy.01 ZeroAmount"),
                         ("@swap buy", "@swap sell"), (ZERO_FILL, "return (1, 0, REASON_MTM_LOSS);"),
                         ("constant REASON_MTM_LOSS = 2;", "constant REASON_MTM_LOSS = 3;")):
            with self.subTest(original=old):
                self.assertIn(old, self.source)
                with self.assertRaises(ValueError):
                    extract(self.source.replace(old, new), self.abi)

    def test_abi_mismatch(self):
        abi = copy.deepcopy(self.abi)
        error = next(e for e in abi if e.get("name") == "MarkUnavailable")
        error["inputs"][0]["type"] = "uint256"
        with self.assertRaises(ValueError):
            extract(self.source, abi)

    def test_wrong_order(self):
        # Move entire instructions with their markers intact.
        lines = self.source.splitlines()
        gate = self.table["buy"][4]
        mark, unpriced = [r["line"] - 1 for r in gate["rejections"]]
        lines[mark], lines[unpriced] = lines[unpriced], lines[mark]
        with self.assertRaises(ValueError):
            extract("\n".join(lines), self.abi)
        lines = self.source.splitlines()
        start = gate["line"] - 1
        lines[start:mark + 1] = lines[start + 2:mark + 1] + lines[start:start + 2]
        with self.assertRaises(ValueError):
            extract("\n".join(lines), self.abi)

    def test_interfaces(self):
        for name in NAMES:
            with self.subTest(contract=name):
                original = json.loads((ROOT / "abi" / (name[:-2] + ".json")).read_text())
                current = artifact(name)
                additions = {"MAX_SLIPPAGE_BPS", "UnpricedHolding"} if name == "LockoutAccountV2" else set()
                stable = [item for item in current if item.get("name") not in additions]
                self.assertEqual(len(current), len(original) + len(additions))
                # Only Solidity's internal type names include the version suffix.
                encoded = re.sub(r"Lockout(Factory|Lens|Account)V2\b", r"Lockout\1", json.dumps(stable))
                self.assertEqual(json.loads(encoded), original)


if __name__ == "__main__":
    unittest.main()
