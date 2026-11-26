# Account gas

Public simulation receipts include intrinsic gas. Fork measurements use gasleft() around the account call and reflect the fork block, caller and warmed state.

Fork values use block 121331862. Fork calls share warmed state, use a live-feed timestamp fixture and supply the ArbSys block-number read. Public calls have transaction receipts and separate transaction access lists. Owner sale quantities and halt state differ between these samples.

| Market | Base block | Step | Public node | Forge fork | Node minus fork |
|---|---:|---|---:|---:|---:|
| NVDA v3 | 121,478,892 | seal | 273,675 | 258,170 | +15,505 |
| NVDA v3 | 121,478,892 | first buy | 421,691 | 358,865 | +62,826 |
| NVDA v3 | 121,478,892 | repeat buy | 285,580 | 105,108 | +180,472 |
| NVDA v3 | 121,478,892 | loss sell | 271,151 | — | — |
| NVDA v3 | 121,478,892 | gate 05 latch | 73,725 | 13,756 | +59,969 |
| NVDA v3 | 121,478,892 | owner sell | 218,640 | 106,044 | +112,596 |
| NVDA v3 | 121,478,892 | release | 51,449 | 8,314 | +43,135 |
| NVDA MetaDEX | 121,478,977 | seal | 273,675 | 255,670 | +18,005 |
| NVDA MetaDEX | 121,478,977 | first buy | 641,432 | 540,763 | +100,669 |
| NVDA MetaDEX | 121,478,977 | repeat buy | 576,443 | 144,255 | +432,188 |
| NVDA MetaDEX | 121,478,977 | loss sell | 395,278 | — | — |
| NVDA MetaDEX | 121,478,977 | gate 05 latch | 73,725 | — | — |
| NVDA MetaDEX | 121,478,977 | owner sell | 425,334 | 145,328 | +280,006 |
| NVDA MetaDEX | 121,478,977 | release | 51,449 | 8,314 | +43,135 |
| SPY MetaDEX | 121,479,087 | seal | 273,675 | 251,670 | +22,005 |
| SPY MetaDEX | 121,479,087 | first buy | 644,588 | 478,608 | +165,980 |
| SPY MetaDEX | 121,479,087 | repeat buy | 413,235 | 142,291 | +270,944 |
| SPY MetaDEX | 121,479,087 | loss sell | 396,508 | — | — |
| SPY MetaDEX | 121,479,087 | gate 05 latch | 73,725 | — | — |
| SPY MetaDEX | 121,479,087 | owner sell | 438,543 | 144,559 | +293,984 |
| SPY MetaDEX | 121,479,087 | release | 51,449 | 8,314 | +43,135 |
| SPY v4 | 121,479,254 | seal | 273,675 | 251,671 | +22,004 |
| SPY v4 | 121,479,254 | first buy | 443,060 | 333,246 | +109,814 |
| SPY v4 | 121,479,254 | repeat buy | 307,184 | 111,264 | +195,920 |
| SPY v4 | 121,479,254 | loss sell | 293,900 | — | — |
| SPY v4 | 121,479,254 | gate 05 latch | 73,869 | — | — |
| SPY v4 | 121,479,254 | owner sell | 241,216 | 118,413 | +122,803 |
| SPY v4 | 121,479,254 | release | 51,449 | 8,314 | +43,135 |
| MSTR v4 | 121,479,324 | seal | 273,675 | 251,671 | +22,004 |
| MSTR v4 | 121,479,324 | first buy | 445,590 | 335,947 | +109,643 |
| MSTR v4 | 121,479,324 | repeat buy | 309,678 | 112,232 | +197,446 |
| MSTR v4 | 121,479,324 | loss sell | 295,605 | — | — |
| MSTR v4 | 121,479,324 | gate 05 latch | 73,869 | — | — |
| MSTR v4 | 121,479,324 | owner sell | 242,921 | 118,279 | +124,642 |
| MSTR v4 | 121,479,324 | release | 51,449 | 8,314 | +43,135 |
| Emergency | 121,479,440 | seal | 273,675 | 258,172 | +15,503 |
| Emergency | 121,479,440 | emergencyWithdraw | 114,786 | 43,409 | +71,377 |
