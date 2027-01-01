// Runs the pick simulations off the page's main thread, so tapping stays quick.
importScripts("engine.js");
let S = null, key = null;
onmessage = ({ data: m }) => {
  if (m.key !== key) { S = DraftEngine.setup(m.pool, m.league); key = m.key; }
  const r = DraftEngine.recommend(S, m.picks, m.seat, { sims: m.sims });
  postMessage({ n: m.n, ...r, list: r.list.map(({ p, ...x }) => ({ id: p.id, ...x })) });
};
