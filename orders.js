'use strict';

const statuses = new Set(['all', 'shipped', 'awaiting', 'progress']);
function statusOf(order) {
  return order.shippedDate ? 'shipped' : order.receivedDate ? 'awaiting' : 'progress';
}
function parseFgFilter(fg) {
  if (!fg) return new Set();
  if (fg instanceof Set) return fg;
  if (Array.isArray(fg)) return new Set(fg.map(s => String(s).trim().toLowerCase()).filter(Boolean));
  if (typeof fg === 'string') return new Set(fg.split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
  return new Set();
}

function parseOptions(query) {
  function integer(name, fallback, max) {
    if (query[name] === undefined) return fallback;
    if (typeof query[name] !== 'string' || !/^\d+$/.test(query[name])) throw new Error(`Invalid ${name}`);
    const value = Number(query[name]);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`Invalid ${name}`);
    return value;
  }
  const search = query.search ?? '';
  const job = query.job ?? query.suffix ?? '';
  const fg = query.fg ?? '';
  const status = query.status ?? 'all';
  if (typeof search !== 'string' || search.length > 200) throw new Error('Search must be at most 200 characters');
  if (typeof job !== 'string' || job.length > 50) throw new Error('Job must be at most 50 characters');
  if (typeof fg === 'string' && fg.length > 2000) throw new Error('FG item must be at most 2000 characters');
  if (typeof fg !== 'string' && !Array.isArray(fg)) throw new Error('Invalid FG item filter');
  if (!statuses.has(status)) throw new Error('Invalid status');
  const fgSet = parseFgFilter(fg);
  return {
    page: integer('page', 1, 2147483647),
    pageSize: integer('pageSize', 100, 100),
    search: search.trim().toLowerCase(),
    job: job.trim().toLowerCase(),
    fg: fgSet,
    fgString: Array.from(fgSet).join(','),
    status
  };
}

function matchesJob(order, job) {
  if (!job) return true;
  const suf = String(order.suffix ?? '').toLowerCase();
  const jobClean = job.replace(/^job\s*/i, '').trim();
  if (suf === job || suf === jobClean) return true;
  if (/^\d+$/.test(jobClean)) {
    if (Number(suf) === Number(jobClean)) return true;
  }
  return suf.includes(jobClean);
}
function scoreOrder(order, terms) {
  if (!terms || terms.length === 0) return 1;

  const orderNum = (order.orderNumber || '').toLowerCase();
  const orderNumClean = orderNum.replace(/[^a-z0-9]/g, '');
  const custNum = (order.customerNumber || '').toLowerCase();
  const custNumClean = custNum.replace(/[^a-z0-9]/g, '');
  const fgItem = (order.fgItem || '').toLowerCase();
  const fgItemClean = fgItem.replace(/[^a-z0-9]/g, '');
  const fgDesc = (order.fgDescription || '').toLowerCase();
  const lotNum = (order.lotNumber || '').toLowerCase();
  const lotNumbers = (order.lotNumbers || []).map(l => String(l).toLowerCase());
  const suffix = String(order.suffix ?? '').toLowerCase();
  const suffixPad = suffix.padStart(2, '0');
  const searchText = (order.searchText || '').toLowerCase();

  let totalScore = 0;

  for (const term of terms) {
    const termClean = term.replace(/[^a-z0-9]/g, '');
    let termScore = 0;

    // 1. Order Number (Top Relevance Priority)
    if (orderNum === term || (orderNumClean && orderNumClean === termClean)) {
      termScore = Math.max(termScore, 10000);
    } else if (orderNum.startsWith(term) || (orderNumClean && orderNumClean.startsWith(termClean))) {
      termScore = Math.max(termScore, 5000);
    } else if (orderNum.includes(term) || (orderNumClean && orderNumClean.includes(termClean))) {
      termScore = Math.max(termScore, 2500);
    }

    // 2. Customer Number
    if (custNum === term || (custNumClean && custNumClean === termClean)) {
      termScore = Math.max(termScore, 2000);
    } else if (custNum.startsWith(term) || (custNumClean && custNumClean.startsWith(termClean))) {
      termScore = Math.max(termScore, 1500);
    } else if (custNum.includes(term)) {
      termScore = Math.max(termScore, 1000);
    }

    // 3. Finished Good Item & Description
    if (fgItem.startsWith(term) || (fgItemClean && fgItemClean.startsWith(termClean))) {
      termScore = Math.max(termScore, 800);
    } else if (fgItem.includes(term) || (fgItemClean && fgItemClean.includes(termClean))) {
      termScore = Math.max(termScore, 600);
    }
    if (fgDesc.includes(term)) {
      termScore = Math.max(termScore, 400);
    }

    // 4. Primary FG Lot Number & Additional Lots
    if (lotNum === term || lotNumbers.includes(term)) {
      termScore = Math.max(termScore, 350);
    } else if (lotNum.startsWith(term) || lotNumbers.some(l => l.startsWith(term))) {
      termScore = Math.max(termScore, 250);
    } else if (lotNum.includes(term) || lotNumbers.some(l => l.includes(term))) {
      termScore = Math.max(termScore, 150);
    }

    // 5. Suffix
    if (suffix === term || suffixPad === term) {
      termScore = Math.max(termScore, 100);
    }

    // 6. Generic searchText fallback if present
    if (termScore === 0 && searchText && searchText.includes(term)) {
      termScore = Math.max(termScore, 10);
    }

    if (termScore === 0) return 0; // Every term must match
    totalScore += termScore;
  }

  return totalScore;
}

function selectOrders(orders, options) {
  const { search, job, fg, status, pageSize } = options;
  const terms = search ? search.split(/\s+/).filter(Boolean) : [];

  const filtered = [];
  const stats = { total: 0, awaiting: 0, progress: 0, shipped: 0 };

  const fgSet = parseFgFilter(fg);

  for (const order of orders) {
    if (status !== 'all' && statusOf(order) !== status) continue;
    if (job && !matchesJob(order, job)) continue;
    if (fgSet.size > 0 && !fgSet.has((order.fgItem || '').trim().toLowerCase())) continue;
    const score = terms.length > 0 ? scoreOrder(order, terms) : 1;
    if (score <= 0) continue;

    order._searchScore = score;
    filtered.push(order);
    stats.total++;
    stats[statusOf(order)]++;
  }

  // Group by orderNumber for pagination
  const groups = [];
  const groupMap = new Map();
  for (const order of filtered) {
    if (!groupMap.has(order.orderNumber)) {
      const group = {
        orderNumber: order.orderNumber,
        score: order._searchScore || 0,
        orders: []
      };
      groupMap.set(order.orderNumber, group);
      groups.push(group);
    }
    const grp = groupMap.get(order.orderNumber);
    if ((order._searchScore || 0) > grp.score) {
      grp.score = order._searchScore;
    }
    grp.orders.push(order);
  }

  // If search was applied, sort groups by relevance score DESC
  if (terms.length > 0) {
    groups.sort((a, b) => b.score - a.score);
  }

  const totalGroups = groups.length;
  const page = Math.min(options.page, Math.max(1, Math.ceil(totalGroups / pageSize)));
  const pagedGroups = groups.slice((page - 1) * pageSize, page * pageSize);
  const pagedOrders = pagedGroups.flatMap(g => g.orders).map(({ searchText, lotNumbers, _searchScore, ...order }) => order);

  for (const o of filtered) delete o._searchScore;

  return {
    orders: pagedOrders,
    total: totalGroups, totalOrders: filtered.length, page, pageSize, stats
  };
}

function getFilteredOrders(orders, options) {
  const { search, job, fg, status } = options;
  const terms = search ? search.split(/\s+/).filter(Boolean) : [];
  const filtered = [];

  const fgSet = parseFgFilter(fg);

  for (const order of orders) {
    if (status !== 'all' && statusOf(order) !== status) continue;
    if (job && !matchesJob(order, job)) continue;
    if (fgSet.size > 0 && !fgSet.has((order.fgItem || '').trim().toLowerCase())) continue;
    if (terms.length > 0) {
      const score = scoreOrder(order, terms);
      if (score <= 0) continue;
      order._searchScore = score;
    }
    filtered.push(order);
  }

  if (terms.length > 0) {
    filtered.sort((a, b) => (b._searchScore || 0) - (a._searchScore || 0));
    for (const o of filtered) delete o._searchScore;
  }

  return filtered;
}

module.exports = { statusOf, parseOptions, selectOrders, getFilteredOrders };

