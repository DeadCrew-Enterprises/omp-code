# Changelog

## 0.4.0

- `verdict.text` gives the pace, such as "20% under pace", where it said "lasts", and "12% over pace" where it said "over pace". The kinds stay.
- New on every meter: `pacePoints`, the pace in points for a narrow row: "−20", "+12".

## 0.3.2

- A `total` says "reset due" when all its accounts are past their reset.

## 0.3.1

- A limit's `total` has an `age` when the readings of all its accounts are out of date.

## 0.3.0

- `formatClock` takes an app's own way to write times and dates.
- A saved reset names every limit it clears, also one that only another account of the provider reports.
- The mean of 5% and 2% prints as 4%, not 3%.

## 0.2.0

- `carryServed` is now `carryOver`. It also keeps an account's last limits when a new report has none.

## 0.1.0

- First release: `parseUsage`, `viewUsage`, `carryServed`, `formatSpan`, `formatClock`, and
  `readAccountExtras` from `@deadcrew/omp-usage/node`.
