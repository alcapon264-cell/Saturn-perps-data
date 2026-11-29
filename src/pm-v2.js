/* Polymarket Data API v2 rows (snake_case, wrapped in { data }) -> the field names this service reads. v1 names pass through, so a v1-shaped row still works. */
export const pmRows = j => Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : []);
const pick = (...v) => v.find(x => x !== undefined && x !== null);
export function pmRow(x) {
  if (!x || typeof x !== 'object') return x;
  return { ...x,
    proxyWallet: pick(x.proxyWallet, x.proxy_wallet), transactionHash: pick(x.transactionHash, x.transaction_hash), eventSlug: pick(x.eventSlug, x.event_slug), asset: pick(x.asset, x.token_id),
    avgPrice: pick(x.avgPrice, x.avg_price), curPrice: pick(x.curPrice, x.cur_price), size: pick(x.size, x.current_size), currentValue: pick(x.currentValue, x.current_value),
    initialValue: pick(x.initialValue, x.initial_value, x.entry_cost_usdc), cashPnl: pick(x.cashPnl, x.cash_pnl, x.unrealized_pnl), percentPnl: pick(x.percentPnl, x.percent_pnl), realizedPnl: pick(x.realizedPnl, x.realized_pnl),
    timestamp: pick(x.timestamp, x.closed_at, x.end_date) };
}
