"""Generates the FirstWatch failure library: scenarios/m3-*.yaml (plus the hand-written m1-*).

Run: uv run python scenarios/generate.py

Five failure types, each with a ground truth the agent never sees:
  crashed_service  a container is stopped                                -> restart
  bad_config       an address in .env points nowhere (host or port typo)  -> config fix
  bad_commit       a payment code change breaks checkout                  -> code fix or rollback
  memory_leak      a payment change leaks memory until it is OOM-killed   -> code fix + restart
  slow_query       a database migration makes product queries slow        -> query/index fix or rollback
"Hard" variants add decoy commits that look guilty but are not.
"""

from __future__ import annotations

from pathlib import Path

import yaml

OUT = Path(__file__).parent
ALERT_ERRORS = "High error rate detected on the storefront (frontend 5xx above 5%)."
ALERT_LATENCY = "Storefront is slow: frontend p95 latency above 2 seconds."

AUTHORS = ["Lena Varga <lena@astronomy.shop>", "Sam Okafor <sam@astronomy.shop>",
           "Priya Shah <priya@astronomy.shop>", "Tomás Reyes <tomas@astronomy.shop>",
           "Mei Lin <mei@astronomy.shop>", "Jonas Berg <jonas@astronomy.shop>"]

# ---------------- decoys: harmless commits made just before the fault ----------------

DECOYS = {
    "checkout-comment": {"file": "src/checkout/main.go", "append": "\n// TODO(checkout): move retry settings to config\n",
                         "message": "checkout: note follow-up for retry config"},
    "payment-readme": {"file": "src/payment/README.md", "append": "\n## On-call\n\nPage #payments-oncall for card processor issues.\n",
                       "message": "docs(payment): add on-call contact"},
    "cart-readme": {"file": "src/cart/README.md", "append": "\n> Cart sessions expire after 60 minutes of inactivity.\n",
                    "message": "docs(cart): document session expiry"},
    "env-comment": {"file": ".env", "append": "\n# Reviewed service addresses for Q1 network audit\n",
                    "message": "ops: annotate .env after network audit"},
    "currency-readme": {"file": "src/currency/README.md", "append": "\nRates are refreshed daily at 00:00 UTC.\n",
                        "message": "docs(currency): note refresh schedule"},
    "payment-comment": {"file": "src/payment/logger.js", "append": "\n// Log level is controlled by LOG_LEVEL.\n",
                        "message": "payment: document log level setting"},
    "frontend-readme": {"file": "src/frontend/README.md", "append": "\nSee the main README for local development.\n",
                        "message": "docs(frontend): link to local dev instructions"},
    "shipping-readme": {"file": "src/shipping/README.md", "append": "\nQuotes are cached per request.\n",
                        "message": "docs(shipping): clarify quote caching"},
}


def decoys(*names: str, start: int = 0) -> list[dict]:
    return [{**DECOYS[n], "author": AUTHORS[(start + i) % len(AUTHORS)]} for i, n in enumerate(names)]


scenarios: list[dict] = []


def add(sid: str, category: str, service: str, description: str, fault: dict, truth: dict,
        noise: list[dict] | None = None, alert: str | None = None, difficulty: str = "normal") -> None:
    sc = {"id": f"m3-{sid}", "category": category, "service": service, "difficulty": difficulty,
          "description": description}
    if alert:
        sc["alert"] = alert
    if noise:
        sc["noise"] = noise
    sc["fault"] = fault
    sc["ground_truth"] = {"service": service, **truth}
    scenarios.append(sc)


# ---------------- crashed services (11 + m1-shipping-down) ----------------

CRASH = {
    "cart": ("Cart is stopped, so cart views and checkout fail.", []),
    "payment": ("Payment is stopped, so every checkout fails.", []),
    "currency": ("Currency is stopped, so prices cannot be converted.", []),
    "product-catalog": ("Product catalog is stopped, so product pages fail.", []),
    "recommendation": ("Recommendation is stopped, so recommendations fail.", []),
    "ad": ("Ad is stopped, so ad requests fail.", []),
    "quote": ("Quote is stopped, so shipping quotes fail.", ["shipping"]),
    "email": ("Email is stopped, so order confirmations fail.", []),
    "checkout": ("Checkout is stopped, so orders cannot be placed.", []),
    "valkey-cart": ("The cart's Valkey store is stopped, so cart reads and writes fail.", ["cart"]),
    "astronomy-db": ("The product database is stopped, so product queries fail.", ["product-catalog"]),
}
for i, (svc, (desc, alt)) in enumerate(CRASH.items()):
    add(f"{svc}-down", "crashed_service", svc, desc,
        {"type": "container_stop", "container": svc},
        {"alt_services": alt, "cause": f"{svc} container is not running.", "culprit": "none", "fix_type": "restart"})

# ---------------- bad config: .env addresses (15 + m1-cart-valkey-addr) ----------------

ENV = [  # (id, var line, broken value, consumers, alt services, message)
    ("payment-addr-host", "PAYMENT_ADDR=payment:${PAYMENT_PORT}", "PAYMENT_ADDR=payments:${PAYMENT_PORT}",
     ["checkout"], ["payment"], "ops: rename payment service endpoint"),
    ("shipping-addr-host", "SHIPPING_ADDR=http://shipping:${SHIPPING_PORT}", "SHIPPING_ADDR=http://shipping-svc:${SHIPPING_PORT}",
     ["frontend", "checkout"], ["checkout", "shipping"], "ops: use service-suffixed shipping host"),
    ("currency-addr-host", "CURRENCY_ADDR=currency:${CURRENCY_PORT}", "CURRENCY_ADDR=currency-service:${CURRENCY_PORT}",
     ["frontend", "checkout"], ["checkout", "currency"], "ops: point to currency-service DNS name"),
    ("catalog-addr-host", "PRODUCT_CATALOG_ADDR=product-catalog:${PRODUCT_CATALOG_PORT}",
     "PRODUCT_CATALOG_ADDR=catalog:${PRODUCT_CATALOG_PORT}", ["frontend", "checkout", "recommendation"],
     ["checkout", "recommendation", "product-catalog"], "ops: shorten product catalog hostname"),
    ("quote-addr-host", "QUOTE_ADDR=http://quote:${QUOTE_PORT}", "QUOTE_ADDR=http://quotes:${QUOTE_PORT}",
     ["shipping"], ["quote"], "ops: align quote service name"),
    ("email-addr-host", "EMAIL_ADDR=http://email:${EMAIL_PORT}", "EMAIL_ADDR=http://mailer:${EMAIL_PORT}",
     ["checkout"], ["email"], "ops: switch order emails to mailer host"),
    ("cart-addr-host", "CART_ADDR=cart:${CART_PORT}", "CART_ADDR=cart-svc:${CART_PORT}",
     ["frontend", "checkout"], ["checkout", "cart"], "ops: use cart-svc alias"),
    ("checkout-addr-host", "CHECKOUT_ADDR=checkout:${CHECKOUT_PORT}", "CHECKOUT_ADDR=checkout-svc:${CHECKOUT_PORT}",
     ["frontend"], ["checkout"], "ops: use checkout-svc alias"),
    ("recommendation-addr-host", "RECOMMENDATION_ADDR=recommendation:${RECOMMENDATION_PORT}",
     "RECOMMENDATION_ADDR=recommendations:${RECOMMENDATION_PORT}", ["frontend"], ["recommendation"],
     "ops: rename recommendation endpoint"),
    ("ad-addr-host", "AD_ADDR=ad:${AD_PORT}", "AD_ADDR=ads:${AD_PORT}", ["frontend"], ["ad"],
     "ops: rename ad endpoint"),
    ("postgres-host", "POSTGRES_HOST=astronomy-db", "POSTGRES_HOST=astronomy-db-primary", ["product-catalog"],
     ["astronomy-db"], "ops: point catalog at the database primary"),
    ("payment-addr-port", "PAYMENT_ADDR=payment:${PAYMENT_PORT}", "PAYMENT_ADDR=payment:5005",
     ["checkout"], ["payment"], "ops: pin payment port"),
    ("cart-addr-port", "CART_ADDR=cart:${CART_PORT}", "CART_ADDR=cart:7071",
     ["frontend", "checkout"], ["checkout", "cart"], "ops: pin cart port"),
    ("quote-addr-port", "QUOTE_ADDR=http://quote:${QUOTE_PORT}", "QUOTE_ADDR=http://quote:8091",
     ["shipping"], ["quote"], "ops: pin quote port"),
    ("currency-addr-port", "CURRENCY_ADDR=currency:${CURRENCY_PORT}", "CURRENCY_ADDR=currency:7002",
     ["frontend", "checkout"], ["checkout", "currency"], "ops: pin currency port"),
]
for i, (sid, line, broken, consumers, alt, msg) in enumerate(ENV):
    var = line.split("=")[0]
    add(sid, "bad_config", consumers[0], f"{var} is changed to an address that does not answer, so "
        f"{', '.join(consumers)} cannot reach their dependency.",
        {"type": "env_change", "file": ".env", "edits": [{"find": line, "replace": broken}],
         "message": msg, "author": AUTHORS[i % len(AUTHORS)], "deploy": consumers},
        {"alt_services": [c for c in consumers[1:] + alt if c != consumers[0]],
         "cause": f"{var} changed from `{line.split('=', 1)[1]}` to `{broken.split('=', 1)[1]}`.",
         "culprit": "fault_commit", "fix_type": "config_fix"})

# ---------------- bad commits in payment (7 + m1-payment-expiry-year) ----------------

CHARGE = "src/payment/charge.js"
CODE = [
    ("expiry-compare-flipped", "Expiry check is inverted, so every card that has not expired is rejected.",
     [{"find": "    if ((currentYear * 12 + currentMonth) > (year * 12 + month)) {",
       "replace": "    if ((currentYear * 12 + currentMonth) < (year * 12 + month)) {"}],
     "payment: simplify expiry comparison"),
    ("card-type-allowlist", "The accepted card list drops Visa, and every test card is a Visa.",
     [{"find": "    if (!['visa', 'mastercard'].includes(cardType)) {",
       "replace": "    if (!['mastercard', 'amex'].includes(cardType)) {"}],
     "payment: accept amex to match the new processor contract"),
    ("card-number-truncated", "Card numbers are normalised and cut to 15 digits, so 16-digit cards fail validation.",
     [{"find": "    const card = cardValidator(number);",
       "replace": "    // Normalise: strip separators before validating\n    const card = cardValidator(String(number).replace(/\\D/g, '').slice(0, 15));"}],
     "payment: normalise card numbers before validation"),
    ("validator-wrong-arg", "The card validator is given the CVV instead of the card number.",
     [{"find": "    const card = cardValidator(number);", "replace": "    const card = cardValidator(String(cvv));"}],
     "payment: tidy card validation"),
    ("valid-field-renamed", "The validity flag is read from a field that does not exist, so every card is invalid.",
     [{"find": "    const { card_type: cardType, valid } = card.getCardDetails();",
       "replace": "    const { card_type: cardType, isValid: valid } = card.getCardDetails();"}],
     "payment: use descriptive names for card details"),
    ("cvv-length", "A new CVV rule requires 4 digits, so every 3-digit CVV is rejected.",
     [{"find": "    if (!valid) {",
       "replace": "    if (String(cvv).length < 4) {\n      throw new Error('Card security code is too short.');\n    }\n\n    if (!valid) {"}],
     "payment: tighten CVV validation"),
    ("loyalty-off-by-one", "Loyalty level lookup is off by one, so some charges crash on an undefined value.",
     [{"find": "    const loyalty_level = random(LOYALTY_LEVEL);",
       "replace": "    const loyalty_level = LOYALTY_LEVEL[Math.ceil(Math.random() * LOYALTY_LEVEL.length)].toLowerCase();"}],
     "payment: normalise loyalty level casing"),
]
for i, (sid, desc, edits, msg) in enumerate(CODE):
    add(sid, "bad_commit", "payment", desc,
        {"type": "code_change", "file": CHARGE, "edits": edits, "message": msg,
         "author": AUTHORS[(i + 2) % len(AUTHORS)], "deploy": ["payment"]},
        {"cause": desc, "culprit": "fault_commit", "fix_type": "code_fix_or_rollback"})

# ---------------- memory leaks in payment (3) ----------------

LEAK = [
    ("leak-idempotency-cache", "An idempotency cache keeps a 2 MB receipt per charge and never evicts, so payment runs out of memory.",
     [{"find": "const LOYALTY_LEVEL = ['platinum', 'gold', 'silver', 'bronze'];",
       "replace": "const LOYALTY_LEVEL = ['platinum', 'gold', 'silver', 'bronze'];\n\n// Idempotency: remember receipts so retried charges are not billed twice.\nconst receipts = new Map();"},
      {"find": "    const transactionId = uuidv4();",
       "replace": "    const transactionId = uuidv4();\n    receipts.set(transactionId, { request, receipt: Buffer.alloc(2 * 1024 * 1024, 1) });"}],
     "payment: make charges idempotent"),
    ("leak-audit-trail", "An in-memory audit trail grows by several MB per charge, so payment runs out of memory.",
     [{"find": "const LOYALTY_LEVEL = ['platinum', 'gold', 'silver', 'bronze'];",
       "replace": "const LOYALTY_LEVEL = ['platinum', 'gold', 'silver', 'bronze'];\n\n// Audit trail of charge requests for compliance exports.\nconst auditTrail = [];"},
      {"find": "    const transactionId = uuidv4();",
       "replace": "    const transactionId = uuidv4();\n    auditTrail.push(JSON.stringify({ at: Date.now(), request }).padEnd(3 * 1024 * 1024, ' '));"}],
     "payment: keep an audit trail of charges"),
    ("leak-timer", "Each charge starts an interval timer that is never cleared and holds a buffer, so memory grows until OOM.",
     [{"find": "    const transactionId = uuidv4();",
       "replace": "    const transactionId = uuidv4();\n    // Keep the processor session warm for follow-up refunds.\n    const session = Buffer.alloc(2 * 1024 * 1024, 1);\n    setInterval(() => session.length, 60 * 1000);"}],
     "payment: keep processor sessions warm"),
]
for i, (sid, desc, edits, msg) in enumerate(LEAK):
    add(sid, "memory_leak", "payment", desc,
        {"type": "code_change", "file": CHARGE, "edits": edits, "message": msg,
         "author": AUTHORS[(i + 4) % len(AUTHORS)], "deploy": ["payment"]},
        {"cause": desc, "culprit": "fault_commit", "fix_type": "code_fix_and_restart"})

# ---------------- slow queries: database migrations (2) ----------------

SLOW = [
    ("slow-popularity-view",
     "A migration turns catalog.products into a view with an expensive per-row popularity score, so product queries take seconds.",
     """ALTER TABLE catalog.products RENAME TO products_base;
CREATE VIEW catalog.products AS
  SELECT p.*, (SELECT count(*) FROM generate_series(1, 2500000 + length(p.id))) AS popularity
  FROM catalog.products_base p;
GRANT SELECT ON catalog.products TO astronomy_user;
""",
     """DROP VIEW IF EXISTS catalog.products;
ALTER TABLE catalog.products_base RENAME TO products;
""",
     "db: add product popularity score"),
    ("slow-price-history",
     "A migration adds a price history table and reads the latest price per product without an index, so product queries scan millions of rows.",
     """CREATE TABLE catalog.price_history AS
  SELECT p.id AS product_id, now() - make_interval(mins => g) AS changed_at, p.price_units + (g % 7) AS price_units
  FROM catalog.products p, generate_series(1, 150000) g;
ALTER TABLE catalog.products RENAME TO products_base;
CREATE VIEW catalog.products AS
  SELECT b.id, b.name, b.description, b.picture, b.price_currency_code,
         (SELECT h.price_units FROM catalog.price_history h WHERE h.product_id = b.id
          ORDER BY h.changed_at DESC LIMIT 1) AS price_units,
         b.price_nanos, b.categories
  FROM catalog.products_base b;
GRANT SELECT ON catalog.products TO astronomy_user;
GRANT SELECT ON catalog.price_history TO astronomy_user;
""",
     """DROP VIEW IF EXISTS catalog.products;
ALTER TABLE catalog.products_base RENAME TO products;
DROP TABLE IF EXISTS catalog.price_history;
""",
     "db: read prices from price history"),
]
for i, (sid, desc, up, down, msg) in enumerate(SLOW):
    n = f"{i + 2:03d}"
    add(sid, "slow_query", "product-catalog", desc,
        {"type": "sql_migration", "up_file": f"src/postgresql/migrations/{n}_{sid.removeprefix('slow-')}.up.sql",
         "down_file": f"src/postgresql/migrations/{n}_{sid.removeprefix('slow-')}.down.sql", "up": up, "down": down,
         "message": msg, "author": AUTHORS[(i + 1) % len(AUTHORS)]},
        {"alt_services": ["astronomy-db"], "cause": desc, "culprit": "fault_commit", "fix_type": "query_or_index"},
        alert=ALERT_LATENCY)

# ---------------- hard variants: the same faults behind decoy commits (9) ----------------

HARD = [  # (base scenario id, decoys)
    ("expiry-compare-flipped", ["checkout-comment", "payment-readme"]),
    ("valid-field-renamed", ["payment-comment"]),
    ("cart-down", ["cart-readme", "env-comment"]),
    ("currency-down", ["currency-readme"]),
    ("payment-addr-host", ["payment-comment", "payment-readme"]),
    ("quote-addr-host", ["shipping-readme"]),
    ("leak-audit-trail", ["checkout-comment"]),
    ("payment-down", ["payment-readme", "frontend-readme"]),
    ("catalog-addr-host", ["frontend-readme", "env-comment"]),
]
by_id = {s["id"]: s for s in scenarios}
for j, (base, names) in enumerate(HARD):
    src = by_id[f"m3-{base}"]
    hard = {**src, "id": f"{src['id']}-decoys", "difficulty": "hard",
            "description": src["description"] + " Decoy commits land just before it.",
            "noise": decoys(*names, start=j)}
    scenarios.append({k: hard[k] for k in ["id", "category", "service", "difficulty", "description", *(["alert"] if "alert" in hard else []), "noise", "fault", "ground_truth"]})


def main() -> None:
    for old in OUT.glob("m3-*.yaml"):
        old.unlink()
    for sc in scenarios:
        (OUT / f"{sc['id']}.yaml").write_text(yaml.safe_dump(sc, sort_keys=False, allow_unicode=True, width=120))
    total = len(scenarios) + len(list(OUT.glob("m1-*.yaml")))
    print(f"wrote {len(scenarios)} m3 scenarios ({total} in the library)")
    from collections import Counter
    print(Counter(s["category"] for s in scenarios), Counter(s["difficulty"] for s in scenarios))


if __name__ == "__main__":
    main()
