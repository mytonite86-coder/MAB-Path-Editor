# Stage 7 owner checklist

**Current recommendation: NO-GO for launch pending the owner gates below.** Stage 6A added purchase-scoped individual refund tracking and a fresh server check before individual copy/export. Four owner-fixture tests are still unverified. Historical aggregate access without verified provenance is retained for review.

## Catalog and private checkout

| Offer | USD per seat | Access |
| --- | ---: | --- |
| Individual | $30 | Keep the existing individual Shopify listing and activation flow. |
| Corporate | $25 | Public four-seat starter bundle ($100 one-time), or private invoice of at least four seats. Additional seats on the same verified corporate license are $25 each. |
| Verified education | $21 | Use private owner-approved invoices with distinct initial and expansion variants. |
| Education promotion | $15 | Enable only when authorized. Use a private, separately approved variant. The paid license is lifetime. |
| Pilot | Free | Provision through the classroom admin tool with an explicit end time. |

- The corporate bundle must be a separate product from the private classroom product. Each quantity of the corporate bundle grants four numbered lifetime seats; one refunded bundle revokes four seats. Do not publish the $25 private initial or expansion variants. Keep the bundle draft until signed fulfillment, export, and refund checks complete and launch is authorized.
- Keep education and promotion variants off public sales channels, search, links, and discount codes. The shop owner issues a private invoice to the verified purchaser. Confirm control of a school-issued email address or verify school affiliation through an independent school contact. Do not infer eligibility from an email suffix alone. The approval expires; a successfully paid license remains lifetime unless refunded.
- Run `python classroom_shopify.py approve-education SHOP EMAIL TIER SEATS EXPIRES_AT --school-email-verified`, or use `--affiliation-verified` after that verification. Use `education`, `education-expansion`, or `promotion` for TIER. Include a timezone in the expiry. Put the returned approval in the private order attribute `mab_education_approval`. Check the actual purchaser email and quantity before sending the invoice. The approval works for one order and the specific seat count. Keep it out of public content. Verify that Shopify propagates this private attribute on the intended checkout workflow before accepting real orders.
- For an expansion, run `python classroom_shopify.py expansion SHOP ORIGINAL_ORDER EMAIL`. Put the returned reference in `mab_classroom_expansion`. Use the original purchaser email and match the original tier. For an authorized pilot use `python classroom_admin.py issue PILOT_REFERENCE SEATS --pilot-until EXPIRY`, with a timezone.
- Refund institutional seats as whole itemized units on the original variant. A completed USD refund with original line ID, exact line subtotal and distinct successful transaction IDs is required for automatic capacity reduction. Review ambiguous refunds and cancellations before any manual adjustment. One approved refund must never be entered as multiple refund receipts.

## Backend settings and destinations

- Set the verified `SHOPIFY_SHOP_DOMAIN` and existing `SHOPIFY_WEBHOOK_SECRET`. Keep the existing individual and SVG destinations and pricing unchanged.
- Set `MAB_CORPORATE_BUNDLE_VARIANT_ID` to the verified $100 four-seat bundle variant, distinct from every other variant. Set `MAB_CLASSROOM_CORPORATE_VARIANT_ID`, `MAB_CLASSROOM_CORPORATE_EXPANSION_VARIANT_ID`, `MAB_CLASSROOM_EDUCATION_VARIANT_ID`, and `MAB_CLASSROOM_EXPANSION_VARIANT_ID` to different variants. For an authorized promotion only, set `MAB_CLASSROOM_PROMOTION_VARIANT_ID` and `MAB_CLASSROOM_PROMOTION_ENABLED=true`.
- Configure classroom `orders/paid`, `orders/cancelled`, and `refunds/create` subscriptions on the verified shop to the API origin plus `/api/shopify/webhooks/classroom-orders-paid`, `/api/shopify/webhooks/classroom-orders-cancelled`, and `/api/shopify/webhooks/classroom-refunds-create`, respectively. Do not change the commercial destinations. Check incoming signatures and attribution from fixtures before public access.
- Preserve existing `MONGO_URL`, `DB_NAME`, `JWT_SECRET`, `MAB_ACTIVATION_ENCRYPTION_KEY`, `MAB_LICENSE_FROM_EMAIL` and the three Gmail OAuth sender settings. Do not rotate secrets as part of this release. Classroom licensing uses two additive MongoDB collections, `classroom_licenses` and `classroom_purchases`. Use MongoDB 7 or verify the production version in a disposable copy. Verify unique code-hash index creation, existing commercial indexes, and database backup/restore. Review any earlier institutional records without original line IDs or tier attribution before enabling automated refunds for those records.
- No Stripe setup is part of this checklist. Payment providers are outside classroom seat validation, session release, and export authorization.

## Individual refund readiness

- Run `python individual_reconcile.py` in the backend environment for a read-only historical inventory. For a reviewed environment, `--apply` records attributable Shopify code units and Stripe transaction references. It preserves uncertain legacy access. After the owner has established that a specific account’s entire paid history is represented, require a review reference before using `--apply --confirm-grants-complete ACCOUNT_ID --review-reference CASE`. Never clear the fallback on an incomplete history.
- Keep the existing individual Shopify paid and refund destinations. Verify a settled full refund for a single eligible line matches its original paid line ID, exact USD subtotal and unit quantity. Refunds with incomplete payment evidence, older orders lacking a line snapshot, and partial quantities of a multi-code line go to manual review. Do not choose an arbitrary activated code.
- For existing individual Stripe webhook delivery, the owner separately confirms delivery of `charge.refunded` through the already configured signed Stripe endpoint. Only a fully settled, exact-amount USD charge refund with a matching verified payment-intent reference qualifies. No Stripe configuration or network call is required for the repository verification.
- In staging with fixtures, activate two individual purchases under the same account. Replay a verified refund on the first and verify export still works. Refund the second and confirm a previously opened tab cannot export. Verify historical grandfathered access separately. Validate any native-only store purchase representation before rollout to that channel. Pause if a valid legacy grant is not recognized.

## Sequence after owner authorization

1. Resolve the NO-GO items. Record the actual running backend image/commit and Pages artifact, take a database backup, and confirm restore. The known production branch checkpoint at this review was `526d97702686975e3b8bdf8206db899352edc138`. Verify the deployed backend and Pages artifacts before using it as the rollback reference.
2. Keep the classroom variants private and the new webhooks disabled. Deploy and test the backend against approved isolated fixtures first. Verify health/readiness, startup indexes, and trial seat activation and sign-out. Deploy the web build only after the API checks pass.
3. Import the classroom exercise files at desktop and mobile widths. Check all three finding statuses, edit and rerun, verify nesting restrictions, and verify valid classroom and individual access to exports with existing approved credentials. Verify denied export after seat expiry or disconnect. Do not make a real purchase for these checks.
4. On approved prelaunch fixtures, test signed delivery replay, failed delivery retry, an unauthorized education order, expansion of an occupied license, a duplicate refund, and preservation of another paid grant. Confirm owner review for incomplete payment evidence. Enable private checkout only after these checks and the later owner launch authorization.
5. If the release fails, pause new classroom checkout and new classroom webhook delivery, return web and backend to their recorded running artifacts, and preserve the database and webhook history. Do not restore an old snapshot over new transactions or remove refund markers. Reconcile queued events and outstanding payments before reopening.
