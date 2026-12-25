# Choices and gameplay rules

## Point systems and purchases

Define each currency and its starting balance in the **Points** section. Point type names support the same safe inline formatting as option labels. Negative costs grant points. Spending past zero is allowed only for point types configured to allow a negative balance.

| Setting | Use it to |
| --- | --- |
| **Payment options** (`costOptions`) | Offer different prices or currencies for one choice. The player shows generated amounts and optional labels. |
| `costBySelection` | Change the price across repeat purchases. The last defined price repeats for later purchases. |
| `requiresCostOption`, `minSelected` | Require a base purchase or a minimum number of previous selections before offering a payment choice. |
| `maxSelections` | Limit how often an option or payment choice can be selected. Category and subcategory limits control how many options fit in a section. |
| `countsAsOneSelection` | Make repeated purchases consume one subcategory slot. |
| `bypassSubcategoryMaxSelections` | Allow an auxiliary option without consuming a subcategory slot. |
| Subcategory payment defaults | Supply `costOptions` from the nearest configured ancestor. Use `mergeDefaultCostOptions` to add default costs to the option’s configured payments. |

Design a linear upgrade by defining the base payment first and making the upgrade’s `requiresCostOption` point to payment index `0`. For alternatives, use distinct payments on an option with `maxSelections: 1`. The player tracks the amount actually paid for each selection and uses that amount when refunding it.

## Prerequisites and conflicts

Option IDs identify choices across the document. Use them to require another selection or to declare incompatibilities. The editor updates supported references when it regenerates option IDs after a rename.

```text
fireAffinity && (windAffinity || iceAffinity)
!heavyArmour
training__2
Strength >= 13
group("basicElements") >= 2
subcategory("Primary Color")
```

`training__2` means at least two selections of `training`. Expressions support AND, OR, negation, grouping, point thresholds, named option groups, and category or subcategory scopes. The existing array and AND/OR object formats are also supported. Category and subcategory `requiresOption` gates apply to their contents. Use ordinary conflicts when choices are incompatible, and selection-specific prerequisites when only a later tier has a restriction.

The player shows prerequisites and conflicts in the option details. An option can be removed when its requirements stop being met. Check both directions when testing a rule that depends on several choices.

## Conditional pricing and discounts

- Use `modifiedCosts` on an option or subcategory to set an absolute `cost`, add a `costDelta`, or apply a `costPercent`. Percentage changes round up. Add `minCost` and `maxCost` clamps where needed.
- Match named selections with `id` or `ids`. Use `idsAny` and `minSelected` for a rule that accepts a minimum number of separate sources.
- Matching option rules take precedence over matching subcategory rules. Within the winning scope, the highest-priority matching rule is applied. Legacy `discounts` configurations remain supported.
- Use category or subcategory discount slots to let players assign a limited number of half-price or free purchases. Set eligibility ceilings, currencies, and opt-outs as needed. `discountFirstN` and `discountAmount` can support a discount for initial purchases.
- An option can grant discount slots to specific targets. The option details show automatic grants and applicable pricing rules. A pricing change can ask the player to remove purchases that need to be selected again at the new price.

## Advanced player controls

- **Automatic grants** select related options for free. A grant can be locked or marked as deselectable.
- **Sliders and slider modifiers** let players adjust an attribute and let other choices modify its value. Use fixed effects or let players choose a target where appropriate.
- **Point allocation** lets a player split a fixed cost or grant among configured currencies.
- **Random result tables** let an option roll an outcome and apply its configured grants.
- **Text inputs** on options or subcategories let players record names and other choices. Build exports include supported saved inputs.
- **Point groups and derived totals** let creators organise currencies, gate which point types are enabled, and calculate values from other parts of a build.

Test changes with the live preview and [the verification suite](Testing-and-Contributing.md). These tools check validity and option behaviour. Playtesting is how you assess balance and whether intended builds are reachable.
