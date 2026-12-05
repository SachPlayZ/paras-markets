# Paras

Paras turns a belief about a real-world event into an automatic perp trade, using live prediction-market odds as the trigger.

## Language

### Prediction side

**Event**:
A real-world question on Jupiter Prediction that groups one or more Markets (e.g. "Fed Decision in December?").
_Avoid_: Question, contest

**Market**:
One binary YES/NO outcome inside an Event (e.g. "25 bps cut"), with its own probability and result.
_Avoid_: Outcome, bracket, contract

**Probability**:
The live implied chance (0–1) that a Market resolves YES, derived from its YES prices.
_Avoid_: Odds (in code), price

### Strategy

**Strategy**:
The whole armed object a user creates: watched Market + Trigger + Perp Leg + optional YES Leg, with a lifecycle status.
_Avoid_: Thesis, bet, rule, automation

**Thesis**:
The user's free-text belief attached to a Strategy; descriptive only, never executed.
_Avoid_: Strategy, idea

**Trigger**:
The condition on a Market's Probability or result that, once confirmed, causes the Perp Leg to open.
_Avoid_: Signal, alert, condition

**Perp Leg**:
The perpetual-futures position a Strategy opens on Phoenix when its Trigger fires.
_Avoid_: Trade, hedge, exposure

**YES Leg**:
The optional YES position on the watched Market, bought by the user when arming a Strategy. In Live the user signs the order through the `LiveYesOrders` port and arming does not buy YES.
_Avoid_: Prediction trade, side bet

**Related Symbols**:
Perp symbols Paras suggests for an Event; a suggestion only, the user may pick any active symbol.
_Avoid_: Pairs, linked markets

**Auto-close**:
Closing a Strategy's open Perp Leg because its watched Market resolved.
_Avoid_: Settlement, exit

### Execution

**Mode**:
Whether Paras trades with real funds: **Paper** (live mainnet data, simulated fills) or **Live** (real orders). Data never crosses modes.
_Avoid_: Testnet, mainnet, devnet, sandbox

**Strategy Sub-account**:
The isolated Phoenix sub-account dedicated to one Live Strategy, holding only that Strategy's margin and at most one position.
_Avoid_: Vault, wallet, account

**Keeper**:
The single Paras service that watches Probabilities and opens or closes Perp Legs as the delegated position authority.
_Avoid_: Bot, worker, executor

**Delegation**:
A user granting the Keeper position authority over one of their Phoenix sub-accounts; trade-only, no withdrawals.
_Avoid_: Approval, permission
