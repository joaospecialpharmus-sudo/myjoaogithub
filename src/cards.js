export function cardPurchase(entry) {
  if (
    entry.type !== "expense" ||
    !entry.bank ||
    !entry.purchase_date ||
    !entry.name
  )
    return null;
  return {
    ...entry,
    purchaseDate: entry.purchase_date,
    merchant: entry.name,
  };
}
export function summarizeCards(
  entries,
  { month, bank = "", person = "" } = {},
) {
  const purchases = entries
    .map(cardPurchase)
    .filter(Boolean)
    .filter(
      (x) =>
        (!month || x.purchaseDate.startsWith(month)) &&
        (!bank || x.bank === bank) &&
        (!person || x.person === person),
    );
  const total = purchases.reduce((sum, x) => sum + x.cents, 0);
  const paid = purchases
    .filter((x) => x.status === "done")
    .reduce((sum, x) => sum + x.cents, 0);
  const groups = new Map(),
    categories = new Map();
  for (const p of purchases) {
    const key = JSON.stringify([p.bank, p.person]);
    if (!groups.has(key))
      groups.set(key, {
        bank: p.bank,
        person: p.person,
        total: 0,
        paid: 0,
        pending: 0,
        count: 0,
        purchases: [],
      });
    const g = groups.get(key);
    g.total += p.cents;
    g.count++;
    g[p.status === "done" ? "paid" : "pending"] += p.cents;
    g.purchases.push(p);
    categories.set(p.category, (categories.get(p.category) || 0) + p.cents);
  }
  return {
    purchases,
    total,
    paid,
    pending: total - paid,
    count: purchases.length,
    groups: [...groups.values()].sort(
      (a, b) => b.total - a.total || a.bank.localeCompare(b.bank),
    ),
    categories: [...categories]
      .map(([name, cents]) => ({ name, cents }))
      .sort((a, b) => b.cents - a.cents || a.name.localeCompare(b.name)),
  };
}
