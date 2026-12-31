# Cross-site actions: idempotency, unknown outcomes and receipts

Section 7 of the [MVP specification](worldwide_agentic_web_mvp_spec.md) lists transactions —
authorization, negotiation and receipts — as an extension area, and section 3.1 already asks
that a write whose outcome is unknown be reported as having one. This page spells out the
three things a site needs in order to make a cross-site write safe, and how they fit
together. It adds no new requirement: it is a pattern for meeting the ones that exist.

A *cross-site action* here means an action a visitor takes on one site that changes
another site's state — a booking, an order, a dispatch. In the runtime's terms, it is a
write another agent site calls through an [action bridge](../skills/agentify-website/references/linking.md).

## The shape of the problem

The caller's browser and the callee's site can disagree about whether a write happened.
The network between them drops, the user reloads, the user presses the button twice, the
model retries after a slow reply. Every one of those leaves the same question on the
table: *did this write land?*

Three answers are needed, and each belongs to a different side.

| Question | Answered by | Needs |
| --- | --- | --- |
| May this write run at all? | the callee | the caller's confirmation, its own rules |
| May this write run twice? | the callee | an idempotency key the caller owns |
| What did it change? | both | a receipt, signed by the callee |

## 1. Idempotency: a key the caller owns

The caller picks a key for the write it wants and reuses it for every retry of the same
intent. The callee stores the key with the result of the write and returns the stored
result when the same key arrives again, instead of doing the work twice.

- The key must be the caller's, not the callee's, and not a timestamp: a retry has to
  produce the same key, and two different intents must not produce the same one.
- The callee must bind the key to the arguments. The same key with different arguments is
  a conflict, not a replay, and is refused with the reason.
- The key must survive a reload, a second tab and a model retry. A key held only in the
  turn's memory protects nothing.
- The key must not carry anything personal. A booking reference, a dispatch number or a
  hash of the request is enough; a name, an email or a phone number is not.

The runtime's [budget rules](../skills/agentify-website/references/network_design.md) mean
a model may call the same partner again in a later turn, so the key cannot be the turn's
identity either.

## 2. The unknown outcome: a state machine, not a guess

A write that has begun and whose reply never arrives has an unknown outcome. The
callee cannot retry it on the caller's behalf and it cannot report success it did not
observe. What it can do is remember that the attempt started, and let the caller ask.

The usual shape is three states:

- **accepted** — the work is done, and its result is stored against the key.
- **unknown** — the attempt began and no result was observed. A retry with the same key
  does not start new work; it reports what is known, and finishes the work if the
  operation is safe to finish exactly once.
- **refused** — the callee's own rules refused the write, with a reason the caller can
  show the visitor.

Two rules make this work across a disconnect:

- **Never report success you did not observe.** If the call timed out, the answer is
  "unknown", not "done".
- **Never silently start the work again.** A key that is already in the unknown state
  resolves to that state until the caller resolves it.

The caller then has three moves, and the site should offer all three: ask the callee what
became of the key, finish the attempt if the callee supports it, or start a new attempt
with a new key. A visitor who was told "the network went quiet" deserves a way to finish,
not a dead end.

## 3. Receipts: what both sides can check

A receipt is a signed statement about what a write changed: the identifiers, the amount,
the moment, and the status. Both sides keep it, and each can show it later.

- It is signed by the callee, with a key the callee publishes. The caller verifies the
  signature in the browser, against that published key, and shows the result.
- It covers the facts of the write — the booking or job number, the parcel or line items,
  the fee, the timestamp — so a changed amount does not verify.
- It does not carry the visitor's personal details. A receipt is about the transaction,
  not about the person.
- Key rotation must not invalidate history: publish the retired public keys alongside the
  current one, and let a receipt be verified against the key that signed it, identified by
  a key id.

The reconciliation that follows is the other half: a page that shows its receipts lets a
visitor, or the other site, confirm what happened without asking either assistant. The
assistant does not need to be involved in verification at all, and should not be asked to
assert it.

## Putting the three together

The callee's write path reads roughly:

```
key = request.idempotency_key
if key is known:            return the stored result (or the conflict reason)
if the request breaks the site's own rules:   return the refusal
start the work; remember the key as unknown
finish; store the result and a signed receipt against the key
```

The caller's side reads:

```
mandate = the confirmation the visitor already gave
result = call the partner with the mandate's request and a fresh idempotency key
if the reply is lost:  the attempt is unknown, not failed — resolve it by asking
```

Two rules keep the two sides honest. The caller must not invent a key per retry, and the
callee must not accept a key it has already used with different arguments. Together they
turn a lost reply from a silent duplicate into a state both sides can name.

## A reference implementation

[`@niuzisen/counter-kit`](https://www.npmjs.com/package/@niuzisen/counter-kit) is a small
zero-dependency library that implements the three pieces — confirmation binding
(mandates), idempotency with an explicit unknown-outcome state machine, and signed
receipts with non-breaking key rotation — on top of WebCrypto only. It is Apache-2.0 and
is used in production by
[Conveyor](https://github.com/niu602/Conveyor), two open agentic websites that complete
one real cross-site transaction between them: a pizza shop hands a delivery to a courier
desk, the desk signs a receipt, and both pages verify it in the browser.

It is offered here as a worked example of the pattern, not as a requirement: the
requirements above are met by any implementation that follows them.

## Checklist for a site that writes across sites

- [ ] The caller owns the idempotency key, reuses it on every retry, and keeps it out of
      the model-visible request.
- [ ] The callee stores the key with its result, refuses the same key with different
      arguments, and reports a repeat as a replay.
- [ ] A write that began without an observed result is reported as unknown, and a retry
      does not start it again.
- [ ] The caller can ask the callee what became of an attempt, and the site offers the
      visitor a way to finish.
- [ ] The result is a signed receipt over the transaction's facts, with no personal
      details in it.
- [ ] The signing key's public half is published, and retired keys stay published so old
      receipts still verify.
- [ ] Verification happens in the browser, against the published key, and never by asking
      an assistant.
