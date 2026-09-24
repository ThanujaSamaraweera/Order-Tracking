const state = {
  orders: [],
  demo: false,
  page: 1,
  total: 0,
  totalOrders: 0,
  pageSize: 100,
  loading: false,
  hasData: false,
  refreshing: false,
  updatedAt: null,
  selectedFgs: new Map(), // Map<string, { item, description }>
  get selectedFg() { return this.selectedFgs.values().next().value || null; }
};

const $ = selector => document.querySelector(selector);
const $$ = selector => (typeof document !== 'undefined' && document.querySelectorAll ? document.querySelectorAll(selector) : []);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const dateFormatter = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
const formatDate = value => {
  if (!value) return '\u2014';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '\u2014' : dateFormatter.format(date);
};
const statusOf = order => order.shippedDate ? 'shipped' : order.receivedDate ? 'awaiting' : 'progress';
const statusLabel = status => ({ shipped: 'Shipped', awaiting: 'Awaiting shipment', progress: 'In progress' }[status]);

let ordersController;
let requestVersion = 0;
let searchTimer;
let detailController;
let detailVersion = 0;
let syncTimer;
let expandedGroups = new Set();
let isFirstLoad = true;
let fgSearchTimer;
let fgFocusedIndex = -1;
let fgItems = [];

/* ==========================================================================
   Theme Switcher Management
   ========================================================================== */
function initTheme() {
  const hasStorage = typeof localStorage !== 'undefined';
  const hasWindow = typeof window !== 'undefined';
  const savedTheme = hasStorage ? localStorage.getItem('basilur_theme') : null;
  const systemPrefersDark = hasWindow && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const initialTheme = savedTheme || (systemPrefersDark ? 'dark' : 'light');
  applyTheme(initialTheme);

  $('#theme-toggle-btn')?.addEventListener('click', () => {
    const currentTheme = document.documentElement?.getAttribute('data-theme') || 'light';
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    applyTheme(newTheme);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('basilur_theme', newTheme);
    }
  });

  if (hasWindow && window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => {
      if (typeof localStorage === 'undefined' || !localStorage.getItem('basilur_theme')) {
        applyTheme(e.matches ? 'dark' : 'light');
      }
    });
  }
}

function applyTheme(theme) {
  document.documentElement?.setAttribute('data-theme', theme);
  const label = $('#theme-label');
  if (label) {
    label.textContent = theme === 'dark' ? 'Dark' : 'Light';
  }
  const toggleBtn = $('#theme-toggle-btn');
  if (toggleBtn) {
    toggleBtn.setAttribute('title', `Current: ${theme === 'dark' ? 'Dark Mode' : 'Light Mode'} (Click to switch)`);
  }
}

/* ==========================================================================
   Branded Loading Screen
   ========================================================================== */
function setBrandedLoader(visible, message = 'Synchronizing orders from ERP...') {
  const loader = $('#branded-loader');
  const msgEl = $('#loader-status-text');
  if (!loader) return;
  if (msgEl && message) msgEl.textContent = message;

  if (visible) {
    loader.classList.add?.('visible');
    loader.setAttribute?.('aria-hidden', 'false');
  } else {
    loader.classList.remove?.('visible');
    loader.setAttribute?.('aria-hidden', 'true');
  }
}

/* ==========================================================================
   Status & Sync Management
   ========================================================================== */
function showSyncStatus(payload) {
  state.refreshing = Boolean(payload.refreshing);
  const syncStatusEl = $('#sync-status');
  if (syncStatusEl) {
    syncStatusEl.textContent = payload.refreshing
      ? (state.hasData ? 'Showing saved orders. Updating from ERP in the background...' : 'Preparing the first order snapshot. Future visits will use saved data.')
      : payload.refreshError || '';
  }
  const badgeEl = $('#data-badge');
  if (badgeEl) {
    badgeEl.textContent = state.demo ? 'DEMO DATA' : !state.hasData ? 'LOADING' : payload.stale || payload.refreshing || payload.refreshError ? 'SAVED DATA' : 'LIVE DATA';
  }
  const refreshBtn = $('#refresh-button');
  if (refreshBtn) {
    refreshBtn.disabled = state.loading || state.refreshing;
    refreshBtn.classList.toggle('loading', state.loading || state.refreshing);
  }
}

function scheduleSync(delay = 3000) {
  clearTimeout(syncTimer);
  const version = requestVersion;
  syncTimer = setTimeout(async () => {
    try {
      const response = await fetch('/api/orders/status', { cache: 'no-store' });
      if (!response.ok) throw new Error('Status unavailable');
      const status = await response.json();
      if (version !== requestVersion) return;
      if (status.available && (!state.hasData || status.updatedAt && status.updatedAt !== state.updatedAt)) {
        await loadOrders(state.page, false, true);
        return;
      }
      showSyncStatus(status);
      if (!status.available && !status.refreshing && status.refreshError) {
        await loadOrders(state.page);
        return;
      }
      scheduleSync(status.refreshing ? 3000 : 30000);
    } catch {
      if (version !== requestVersion) return;
      showSyncStatus({ refreshError: state.hasData ? 'Showing saved orders. Could not check for updates.' : 'Could not check ERP progress. Refresh to retry.' });
      scheduleSync(30000);
    }
  }, delay);
}

function updateStats(stats) {
  for (const [id, key] of [['total-orders', 'total'], ['awaiting-shipment', 'awaiting'], ['in-progress', 'progress'], ['shipped-orders', 'shipped']]) {
    const el = $('#' + id);
    if (el) el.textContent = stats ? stats[key].toLocaleString() : '--';
  }
  const navCount = $('#nav-order-count');
  if (navCount) {
    navCount.textContent = stats ? stats.total.toLocaleString() : '--';
  }
}

function updatePager() {
  const pages = Math.max(1, Math.ceil(state.total / state.pageSize));
  const pageLabel = $('#page-label');
  if (pageLabel) {
    pageLabel.textContent = state.total ? `Page ${state.page.toLocaleString()} of ${pages.toLocaleString()}` : 'No pages';
  }
  const prevBtn = $('#previous-page');
  if (prevBtn) prevBtn.disabled = state.loading || state.page <= 1;
  const nextBtn = $('#next-page');
  if (nextBtn) nextBtn.disabled = state.loading || state.page >= pages;
}

function setLoading(loading) {
  state.loading = loading;
  const refreshBtn = $('#refresh-button');
  if (refreshBtn) {
    refreshBtn.disabled = loading || state.refreshing;
    refreshBtn.classList.toggle('loading', loading || state.refreshing);
  }
  $('#orders-body')?.setAttribute('aria-busy', String(loading));
  updatePager();
}

/* ==========================================================================
   Order Data Fetching
   ========================================================================== */
async function loadOrders(page = state.page, refresh = false, background = false) {
  clearTimeout(searchTimer);
  clearTimeout(syncTimer);
  ordersController?.abort();
  const controller = new AbortController();
  ordersController = controller;
  const version = ++requestVersion;
  const preserveView = state.hasData && (refresh || background);

  if (isFirstLoad) {
    setBrandedLoader(true, 'Initializing Basilur Order Atlas...');
  } else if (refresh && !background) {
    setBrandedLoader(true, 'Refreshing data from ERP...');
  }

  if (!background) setLoading(true);
  if (!preserveView) {
    updateStats(null);
    const resultCountEl = $('#result-count');
    if (resultCountEl) resultCountEl.textContent = 'Loading orders...';
    const ordersBody = $('#orders-body');
    if (ordersBody) ordersBody.innerHTML = '<tr><td colspan="8" class="empty-state">Loading order movement...</td></tr>';
  }

  try {
    const searchVal = $('#search-input')?.value?.trim() || '';
    const jobVal = $('#job-search-input')?.value?.trim() || '';
    const statusVal = $('#status-filter')?.value || 'all';
    const fgVal = Array.from(state.selectedFgs.keys()).join(',');
    const params = new URLSearchParams({
      page: String(page),
      pageSize: String(state.pageSize),
      search: searchVal,
      status: statusVal
    });
    if (jobVal) params.set('job', jobVal);
    if (fgVal) params.set('fg', fgVal);
    if (refresh) params.set('refresh', '1');
    const response = await fetch('/api/orders?' + params, { signal: controller.signal, cache: 'no-store' });
    if (!response.ok) throw new Error('Could not load order data');
    const payload = await response.json();
    if (version !== requestVersion) return;
    if (payload.loading) {
      showSyncStatus(payload);
      const resEl = $('#result-count');
      if (resEl) resEl.textContent = 'Preparing order data...';
      scheduleSync();
      return;
    }
    state.hasData = true;
    state.updatedAt = payload.updatedAt;
    state.orders = payload.orders;
    state.total = payload.total;
    state.totalOrders = payload.totalOrders;
    state.page = payload.page;
    state.pageSize = payload.pageSize;
    state.demo = payload.demo;
    const connEl = $('#connection-label');
    if (connEl) connEl.textContent = state.demo ? 'Demo mode' : 'Connected';
    const badgeEl = $('#data-badge');
    if (badgeEl) badgeEl.textContent = state.demo ? 'DEMO DATA' : 'LIVE DATA';
    const updatedEl = $('#last-updated');
    if (updatedEl) {
      updatedEl.textContent = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(payload.updatedAt));
    }
    updateStats(payload.stats);
    renderOrders();
    updateActiveFiltersBar();
    showSyncStatus(payload);
    if (!state.demo) scheduleSync(payload.refreshing ? 3000 : 30000);
  } catch (error) {
    if (version !== requestVersion || error.name === 'AbortError') return;
    if (preserveView) {
      showSyncStatus({ refreshError: 'Update failed. Showing the last loaded orders. Refresh to retry.' });
      scheduleSync(30000);
      return;
    }
    state.hasData = false;
    state.refreshing = false;
    state.orders = [];
    state.total = 0;
    state.totalOrders = 0;
    state.page = 1;
    updateStats(null);
    const resEl = $('#result-count');
    if (resEl) resEl.textContent = 'Order data unavailable. Refresh to retry.';
    const ordersBody = $('#orders-body');
    if (ordersBody) ordersBody.innerHTML = '<tr><td colspan="8" class="empty-state error">Could not load order data. Check the server connection and refresh.</td></tr>';
    const connEl = $('#connection-label');
    if (connEl) connEl.textContent = 'Unavailable';
    const badgeEl = $('#data-badge');
    if (badgeEl) badgeEl.textContent = 'UNAVAILABLE';
    const updatedEl = $('#last-updated');
    if (updatedEl) updatedEl.textContent = '--';
  } finally {
    if (version === requestVersion) {
      setLoading(false);
      if (isFirstLoad) {
        isFirstLoad = false;
        setTimeout(() => setBrandedLoader(false), 300);
      } else if (refresh && !background) {
        setTimeout(() => setBrandedLoader(false), 200);
      }
    }
  }
}

function syncFilterUI(status) {
  const filterSelect = $('#status-filter');
  if (filterSelect && filterSelect.value !== status) {
    filterSelect.value = status;
  }

  $$('.chip-filter').forEach(chip => {
    chip.classList?.toggle('active', chip.dataset.val === status);
  });

  $$('.stat-card').forEach(card => {
    card.classList?.toggle('active', card.dataset.status === status);
  });
}

function updateActiveFiltersBar() {
  const bar = $('#active-filters-bar');
  const tagsContainer = $('#active-filter-tags');
  if (!bar || !tagsContainer) return;

  const searchVal = $('#search-input')?.value?.trim?.() || '';
  const jobVal = $('#job-search-input')?.value?.trim?.() || '';
  const statusVal = $('#status-filter')?.value || 'all';

  const tags = [];
  if (searchVal) {
    tags.push({
      type: 'search',
      label: `Order: "${searchVal}"`,
      clear: () => {
        const input = $('#search-input');
        if (input) input.value = '';
        $('#search-clear-btn')?.classList?.remove?.('visible');
        applyFilters(true);
      }
    });
  }
  if (jobVal) {
    tags.push({
      type: 'job',
      label: `Job #${jobVal}`,
      clear: () => {
        const input = $('#job-search-input');
        if (input) input.value = '';
        $('#job-search-clear-btn')?.classList?.remove?.('visible');
        applyFilters(true);
      }
    });
  }
  if (state.selectedFgs.size > 0) {
    if (state.selectedFgs.size <= 3) {
      for (const [itemCode, fgObj] of state.selectedFgs.entries()) {
        tags.push({
          type: 'fg',
          label: `FG: ${itemCode}`,
          clear: () => {
            toggleFgItem(fgObj);
          }
        });
      }
    } else {
      tags.push({
        type: 'fg',
        label: `${state.selectedFgs.size} FGs Selected`,
        clear: () => {
          clearFgSelection(false);
          applyFilters(true);
        }
      });
    }
  }
  if (statusVal && statusVal !== 'all') {
    const statusLabel = statusVal === 'awaiting' ? 'Awaiting shipment' : statusVal === 'progress' ? 'In progress' : 'Shipped';
    tags.push({
      type: 'status',
      label: `Status: ${statusLabel}`,
      clear: () => {
        syncFilterUI('all');
        applyFilters(true);
      }
    });
  }

  if (tags.length === 0) {
    if (bar.style) bar.style.display = 'none';
    tagsContainer.innerHTML = '';
    return;
  }

  if (bar.style) bar.style.display = 'flex';
  tagsContainer.innerHTML = tags.map((t, idx) => `
    <span class="active-tag-chip">
      ${escapeHtml(t.label)}
      <button type="button" class="active-tag-remove" aria-label="Remove filter" data-idx="${idx}">✕</button>
    </span>
  `).join('');

  tagsContainer.querySelectorAll?.('.active-tag-remove')?.forEach?.(btn => {
    btn.addEventListener?.('click', (e) => {
      e?.stopPropagation?.();
      const idx = Number(btn.dataset?.idx);
      tags[idx]?.clear?.();
    });
  });
}

function applyFilters(immediate = false) {
  clearTimeout(searchTimer);
  clearTimeout(syncTimer);
  ordersController?.abort();
  state.page = 1;
  expandedGroups.clear();
  updateActiveFiltersBar();

  if (immediate) {
    ++requestVersion;
    setLoading(true);
    updateStats(null);
    const resCount = $('#result-count');
    if (resCount) resCount.textContent = 'Searching orders...';
    loadOrders(1);
  } else {
    searchTimer = setTimeout(() => {
      ++requestVersion;
      setLoading(true);
      const resCount = $('#result-count');
      if (resCount) resCount.textContent = 'Searching orders...';
      loadOrders(1);
    }, 250);
  }
}

/* ==========================================================================
   Order Grouping & Dates Calculation
   ========================================================================== */
function groupOrders(orders) {
  const groups = [];
  const map = new Map();
  for (const order of orders) {
    const key = order.orderNumber;
    if (map.has(key)) {
      map.get(key).suffixes.push(order);
    } else {
      const group = { orderNumber: key, suffixes: [order] };
      map.set(key, group);
      groups.push(group);
    }
  }
  return groups;
}

function groupStatus(suffixes) {
  const hasProgress = suffixes.some(o => statusOf(o) === 'progress');
  const hasAwaiting = suffixes.some(o => statusOf(o) === 'awaiting');
  if (hasProgress) return 'progress';
  if (hasAwaiting) return 'awaiting';
  return 'shipped';
}

function latestDate(dates) {
  const valid = dates.filter(Boolean).map(d => new Date(d).getTime()).filter(t => !isNaN(t));
  return valid.length ? new Date(Math.max(...valid)).toISOString().slice(0, 10) : null;
}

function earliestDate(dates) {
  const valid = dates.filter(Boolean).map(d => new Date(d).getTime()).filter(t => !isNaN(t));
  return valid.length ? new Date(Math.min(...valid)).toISOString().slice(0, 10) : null;
}

/* ==========================================================================
   Render Orders Table
   ========================================================================== */
function renderOrders() {
  const groups = groupOrders(state.orders);
  const first = state.total ? (state.page - 1) * state.pageSize + 1 : 0;
  const last = first ? first + groups.length - 1 : 0;
  const resCount = $('#result-count');
  if (resCount) {
    resCount.textContent = `${first.toLocaleString()}\u2013${last.toLocaleString()} of ${state.total.toLocaleString()} orders \u00b7 ${state.totalOrders.toLocaleString()} total`;
  }

  const ordersBody = $('#orders-body');
  if (!ordersBody) return;

  if (!groups.length) {
    ordersBody.innerHTML = `
      <tr>
        <td colspan="8" class="empty-state">
          <div class="empty-state-card">
            <h4 class="empty-title">No orders match these filters.</h4>
            <p class="empty-desc">No order records found matching the current search keyword or status filter.</p>
            <button class="filter-btn" id="empty-reset-btn">Reset all filters</button>
          </div>
        </td>
      </tr>`;
    $('#empty-reset-btn')?.addEventListener('click', () => {
      const searchInput = $('#search-input');
      if (searchInput) searchInput.value = '';
      $('#search-clear-btn')?.classList.remove('visible');
      const jobSearchInput = $('#job-search-input');
      if (jobSearchInput) jobSearchInput.value = '';
      $('#job-search-clear-btn')?.classList.remove('visible');
      clearFgSelection();
      syncFilterUI('all');
      applyFilters(true);
    });
    return;
  }

  let html = '';
  for (const group of groups) {
    const isExpanded = expandedGroups.has(group.orderNumber);
    const gStatus = groupStatus(group.suffixes);
    const customerNumbers = [...new Set(group.suffixes.map(o => o.customerNumber).filter(Boolean))];
    const customerLabel = customerNumbers.length ? customerNumbers[0] : '\u2014';
    const isSingle = group.suffixes.length === 1;
    const singleOrder = isSingle ? group.suffixes[0] : null;

    const subtitleText = isSingle
      ? `Customer ${escapeHtml(customerLabel)} \u00b7 1 FG (Job ${escapeHtml(singleOrder.suffix)})${singleOrder.fgDescription ? ' \u00b7 ' + escapeHtml(singleOrder.fgDescription) : ''}`
      : `Customer ${escapeHtml(customerLabel)} \u00b7 ${group.suffixes.length} FGs`;

    const badgeText = `${group.suffixes.length} ${isSingle ? 'job' : 'jobs'}`;

    html += `<tr class="group-header-row ${isExpanded ? 'expanded' : ''}" data-group="${escapeHtml(group.orderNumber)}" tabindex="0" role="button" aria-expanded="${isExpanded}">
      <td>
        <div class="group-header-cell">
          <span class="expand-chevron" title="${isExpanded ? 'Collapse' : 'Expand'}">${isExpanded ? '▾' : '▸'}</span>
          <div>
            <strong>${escapeHtml(group.orderNumber)}</strong>
            ${isSingle && singleOrder.fgItem ? `<span class="fg-single-tag">${escapeHtml(singleOrder.fgItem)}</span>` : ''}
            <span class="subvalue">${subtitleText}</span>
          </div>
        </div>
      </td>
      <td>${formatDate(earliestDate(group.suffixes.map(o => o.orderDate)))}</td>
      <td>${formatDate(latestDate(group.suffixes.map(o => o.poAddDate)))}</td>
      <td>${formatDate(latestDate(group.suffixes.map(o => o.receivedDate)))}</td>
      <td>${formatDate(latestDate(group.suffixes.map(o => o.mrnPrintedDate)))}</td>
      <td>${formatDate(latestDate(group.suffixes.map(o => o.shippedDate)))}</td>
      <td><span class="status status-${gStatus}"><i></i>${statusLabel(gStatus)}</span></td>
      <td><span class="fg-count-badge">${badgeText}</span></td>
    </tr>`;

    if (isExpanded) {
      for (const order of group.suffixes) {
        const fgLabel = order.fgItem ? `${escapeHtml(order.fgItem)}` : `Job ${escapeHtml(order.suffix)}`;
        const fgDesc = order.fgDescription ? escapeHtml(order.fgDescription) : '';
        html += `<tr class="suffix-row order-row" data-order="${escapeHtml(order.orderNumber)}" data-suffix="${escapeHtml(order.suffix)}" tabindex="0">
          <td>
            <div class="suffix-indent">
              <span class="suffix-connector"></span>
              <div>
                <strong>${fgLabel}</strong>
                <span class="subvalue">${fgDesc ? fgDesc + ' \u00b7 ' : ''}Job ${escapeHtml(order.suffix)} \u00b7 ${order.materialCount || 0} materials</span>
              </div>
            </div>
          </td>
          <td>${formatDate(order.orderDate)}</td>
          <td>${formatDate(order.poAddDate)}</td>
          <td>${formatDate(order.receivedDate)}</td>
          <td>${formatDate(order.mrnPrintedDate)}</td>
          <td>${formatDate(order.shippedDate)}</td>
          <td><span class="status status-${statusOf(order)}"><i></i>${statusLabel(statusOf(order))}</span></td>
          <td><button class="view-btn" aria-label="View ${escapeHtml(order.orderNumber)} job ${escapeHtml(order.suffix)}">View <span>\u2192</span></button></td>
        </tr>`;
      }
    }
  }

  ordersBody.innerHTML = html;

  // Event listeners
  $$('.group-header-row').forEach(row => {
    row.addEventListener('click', () => {
      const orderNum = row.dataset.group;
      if (expandedGroups.has(orderNum)) {
        expandedGroups.delete(orderNum);
      } else {
        expandedGroups.add(orderNum);
      }
      renderOrders();
    });
    row.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        row.click();
      }
    });
  });

  $$('.order-row').forEach(row => {
    row.addEventListener('click', (e) => {
      if (e.target?.closest?.('.view-btn')) return;
      openDetails(row.dataset.order, row.dataset.suffix);
    });
    row.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        openDetails(row.dataset.order, row.dataset.suffix);
      }
    });
  });

  $$('.view-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation?.();
      const row = btn.closest?.('.order-row');
      if (row) openDetails(row.dataset.order, row.dataset.suffix);
    });
  });
}

/* ==========================================================================
   Order Details Dialog
   ========================================================================== */
function cancelDetails() {
  ++detailVersion;
  detailController?.abort();
}

async function openDetails(orderNumber, suffix) {
  const order = state.orders.find(item => item.orderNumber === orderNumber && String(item.suffix) === suffix);
  if (!order) return;
  cancelDetails();
  const version = detailVersion;
  detailController = new AbortController();

  const titleEl = $('#dialog-title');
  if (titleEl) titleEl.textContent = `${order.orderNumber} / Job ${order.suffix}${order.fgItem ? ' — ' + order.fgItem : ''}`;
  const subEl = $('#dialog-subtitle');
  if (subEl) subEl.textContent = `${order.fgDescription || ''} ${order.fgDescription ? '\u00b7 ' : ''}${order.materialCount || 0} distinct materials \u00b7 ${order.lotNumber || 'No lot number'}`;
  const countEl = $('#material-count');
  if (countEl) countEl.textContent = 'Loading...';
  const timelineEl = $('#timeline');
  if (timelineEl) {
    timelineEl.innerHTML = [
      ['Order date', order.orderDate],
      ['PO Add date', order.poAddDate],
      ['Materials received', order.receivedDate],
      ['MRN date (estimate)', order.mrnPrintedDate],
      ['Shipped', order.shippedDate]
    ].map(([label, date], index) => `
      <div class="timeline-step ${date ? 'complete' : ''}">
        <span class="timeline-index">${date ? '\u2713' : String(index + 1).padStart(2, '0')}</span>
        <span><strong>${label}</strong><small>${formatDate(date)}</small></span>
      </div>
    `).join('');
  }

  const matBody = $('#materials-body');
  if (matBody) matBody.innerHTML = '<tr><td colspan="6" class="empty-state">Loading materials...</td></tr>';
  const dialog = $('#detail-dialog');
  if (dialog && !dialog.open) dialog.showModal();

  try {
    const response = await fetch(`/api/orders/${encodeURIComponent(orderNumber)}/${encodeURIComponent(suffix)}/materials`, { signal: detailController.signal });
    if (!response.ok) throw new Error('Material query failed');
    const payload = await response.json();
    if (version !== detailVersion || (dialog && !dialog.open)) return;
    if (countEl) countEl.textContent = `${payload.materials.length} receipt rows`;
    if (matBody) {
      matBody.innerHTML = payload.materials.length ? payload.materials.map(material => `
        <tr>
          <td><strong>${escapeHtml(material.material || '\u2014')}</strong></td>
          <td>${escapeHtml(material.description || '\u2014')}</td>
          <td class="mono">${escapeHtml(material.lotNumber || '\u2014')}</td>
          <td>${formatDate(material.poAddDate)}</td>
          <td>${formatDate(material.receivedDate)}</td>
          <td>${formatDate(material.mrnPrintedDate)}</td>
        </tr>
      `).join('') : '<tr><td colspan="6" class="empty-state">No material rows found.</td></tr>';
    }
  } catch (error) {
    if (version !== detailVersion || error.name === 'AbortError') return;
    if (countEl) countEl.textContent = 'Unavailable';
    if (matBody) matBody.innerHTML = '<tr><td colspan="6" class="empty-state error">Could not load material details. Close and reopen to retry.</td></tr>';
  }
}

/* ==========================================================================
   Export to Excel & Print Report Handlers
   ========================================================================== */
async function exportToExcel() {
  const searchVal = $('#search-input')?.value?.trim() || '';
  const jobVal = $('#job-search-input')?.value?.trim() || '';
  const statusVal = $('#status-filter')?.value || 'all';
  const fgVal = Array.from(state.selectedFgs.keys()).join(',');
  const params = new URLSearchParams({ search: searchVal, job: jobVal, status: statusVal });
  if (fgVal) params.set('fg', fgVal);
  const exportUrl = `/api/orders/export?${params.toString()}`;
  const dateStr = new Date().toISOString().slice(0, 10);
  const filename = `Basilur_Orders_${dateStr}.xlsx`;

  try {
    const res = await fetch(exportUrl);
    if (res.ok) {
      const blob = await res.blob();
      if (typeof window !== 'undefined' && window.URL?.createObjectURL) {
        const blobUrl = window.URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = blobUrl;
        link.download = filename;
        document.body?.appendChild?.(link);
        link.click?.();
        document.body?.removeChild?.(link);
        window.URL.revokeObjectURL(blobUrl);
        return;
      }
    }
  } catch {
    // Fallback to client generation below
  }

  // Client-side fallback using window.XLSX
  if (typeof window !== 'undefined' && window.XLSX && state.orders && state.orders.length) {
    const orders = state.orders;
    const jobRows = orders.map(o => ({
      'Order Number': o.orderNumber,
      'Job': o.suffix,
      'Customer Code': o.customerNumber || '—',
      'FG Item Code': o.fgItem || '—',
      'FG Description': o.fgDescription || '—',
      'Lot Number': o.lotNumber || '—',
      'Order Date': o.orderDate || '—',
      'PO Add Date': o.poAddDate || '—',
      'Materials Received Date': o.receivedDate || '—',
      'MRN Date (Estimate)': o.mrnPrintedDate || '—',
      'Shipped Date': o.shippedDate || '—',
      'Status': o.shippedDate ? 'Shipped' : o.receivedDate ? 'Awaiting shipment' : 'In progress',
      'Total Materials': o.materialCount || 0
    }));

    const groups = groupOrders(orders);
    const contractRows = groups.map(group => {
      const cust = group.suffixes[0]?.customerNumber || '—';
      const gStat = groupStatus(group.suffixes);
      const poAddDate = earliestDate(group.suffixes.map(o => o.poAddDate));
      const orderDate = earliestDate(group.suffixes.map(o => o.orderDate));
      const recDate = latestDate(group.suffixes.map(o => o.receivedDate));
      const mrnDate = latestDate(group.suffixes.map(o => o.mrnPrintedDate));
      const shipDate = latestDate(group.suffixes.map(o => o.shippedDate));
      const totalMat = group.suffixes.reduce((acc, o) => acc + (o.materialCount || 0), 0);

      return {
        'Order Number': group.orderNumber,
        'Customer Code': cust,
        'Order Date': orderDate || '—',
        'PO Add Date': poAddDate || '—',
        'Total Jobs': group.suffixes.length,
        'Materials Received Date': recDate || '—',
        'MRN Date (Estimate)': mrnDate || '—',
        'Shipped Date': shipDate || '—',
        'Overall Status': statusLabel(gStat),
        'Total Materials Count': totalMat
      };
    });

    const wb = window.XLSX.utils.book_new();
    const wsJobs = window.XLSX.utils.json_to_sheet(jobRows);
    const wsContracts = window.XLSX.utils.json_to_sheet(contractRows);

    wsJobs['!cols'] = [
      { wch: 22 }, { wch: 10 }, { wch: 16 }, { wch: 32 }, { wch: 42 },
      { wch: 18 }, { wch: 15 }, { wch: 15 }, { wch: 24 }, { wch: 22 }, { wch: 16 },
      { wch: 20 }, { wch: 16 }
    ];
    wsContracts['!cols'] = [
      { wch: 22 }, { wch: 16 }, { wch: 15 }, { wch: 15 }, { wch: 16 },
      { wch: 24 }, { wch: 22 }, { wch: 16 }, { wch: 24 }, { wch: 22 }
    ];

    window.XLSX.utils.book_append_sheet(wb, wsJobs, 'Job Details');
    window.XLSX.utils.book_append_sheet(wb, wsContracts, 'Order Summary');

    window.XLSX.writeFile(wb, filename);
  }
}

function openPrintPreview() {
  const printDoc = $('#print-document');
  const printDialog = $('#print-dialog');
  if (!printDoc || !printDialog) return;

  const groups = groupOrders(state.orders);
  const nowStr = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date());
  const activeSearch = $('#search-input')?.value?.trim() || 'None';
  const activeStatus = $('#status-filter')?.value || 'all';

  // 1. Contract-Wise Summary Rows HTML
  let contractRowsHtml = '';
  for (const group of groups) {
    const cust = group.suffixes[0]?.customerNumber || '—';
    const gStat = groupStatus(group.suffixes);
    const poAddDate = earliestDate(group.suffixes.map(o => o.poAddDate));
    const orderDate = earliestDate(group.suffixes.map(o => o.orderDate));
    const recDate = latestDate(group.suffixes.map(o => o.receivedDate));
    const mrnDate = latestDate(group.suffixes.map(o => o.mrnPrintedDate));
    const shipDate = latestDate(group.suffixes.map(o => o.shippedDate));
    const totalMat = group.suffixes.reduce((acc, o) => acc + (o.materialCount || 0), 0);

    contractRowsHtml += `
      <tr>
        <td><strong>${escapeHtml(group.orderNumber)}</strong></td>
        <td>${escapeHtml(cust)}</td>
        <td>${formatDate(orderDate)}</td>
        <td>${formatDate(poAddDate)}</td>
        <td><strong>${group.suffixes.length}</strong></td>
        <td>${formatDate(recDate)}</td>
        <td>${formatDate(mrnDate)}</td>
        <td>${formatDate(shipDate)}</td>
        <td><span class="status status-${gStat}">${statusLabel(gStat)}</span></td>
        <td>${totalMat}</td>
      </tr>
    `;
  }

  // 2. Job-Wise Details Rows HTML
  let jobRowsHtml = '';
  for (const order of state.orders) {
    jobRowsHtml += `
      <tr>
        <td><strong>${escapeHtml(order.orderNumber)}</strong></td>
        <td>Job ${escapeHtml(order.suffix)}</td>
        <td>${escapeHtml(order.customerNumber || '—')}</td>
        <td>${escapeHtml(order.fgItem || '—')}</td>
        <td>${escapeHtml(order.fgDescription || '—')}</td>
        <td>${formatDate(order.orderDate)}</td>
        <td>${formatDate(order.poAddDate)}</td>
        <td>${formatDate(order.receivedDate)}</td>
        <td>${formatDate(order.mrnPrintedDate)}</td>
        <td>${formatDate(order.shippedDate)}</td>
        <td><span class="status status-${statusOf(order)}">${statusLabel(statusOf(order))}</span></td>
        <td>${order.materialCount || 0}</td>
      </tr>
    `;
  }

  printDoc.innerHTML = `
    <div class="print-header">
      <div class="print-header-left">
        <img src="/asserts/basilur-transparent.png" alt="Basilur Tea" class="print-logo">
        <div>
          <h2>BASILUR TEA OPERATIONS</h2>
          <p class="print-sub">Enterprise Order Movement Report (Order &amp; Job Analysis)</p>
        </div>
      </div>
      <div class="print-meta">
        <p><strong>Generated:</strong> ${nowStr}</p>
        <p><strong>Filter Status:</strong> ${activeStatus}</p>
        <p><strong>Search Query:</strong> ${escapeHtml(activeSearch)}</p>
        <p><strong>Total Loaded:</strong> ${state.orders.length} Job items / ${groups.length} Orders</p>
      </div>
    </div>

    <!-- Section 1: Order Movement Summary -->
    <div class="print-section">
      <h3 class="print-section-title">1. Order Movement Summary</h3>
      <table class="print-table">
        <thead>
          <tr>
            <th>Order Number</th>
            <th>Customer</th>
            <th>Order Date</th>
            <th>PO Add Date</th>
            <th>Total Jobs</th>
            <th>Materials Rec.</th>
            <th>MRN Date (Est.)</th>
            <th>Shipped Date</th>
            <th>Status</th>
            <th>Materials</th>
          </tr>
        </thead>
        <tbody>
          ${contractRowsHtml || '<tr><td colspan="10">No orders available to display</td></tr>'}
        </tbody>
      </table>
    </div>

    <!-- Section 2: Job Movement Ledger -->
    <div class="print-section">
      <h3 class="print-section-title">2. Job Movement Ledger</h3>
      <table class="print-table">
        <thead>
          <tr>
            <th>Order #</th>
            <th>Job</th>
            <th>Customer</th>
            <th>FG Item Code</th>
            <th>Description</th>
            <th>Order Date</th>
            <th>PO Add Date</th>
            <th>Materials Rec.</th>
            <th>MRN Date</th>
            <th>Shipped</th>
            <th>Status</th>
            <th>Materials</th>
          </tr>
        </thead>
        <tbody>
          ${jobRowsHtml || '<tr><td colspan="12">No orders available to display</td></tr>'}
        </tbody>
      </table>
    </div>

    <div class="print-footer">
      <span>Basilur Tea Operations Portal</span>
      <span>Software Engine Developed &amp; Maintained by <strong>CittaCube</strong></span>
    </div>
  `;

  printDialog.showModal();
}

/* ==========================================================================
   Event Listeners & Initialization
   ========================================================================== */
/* ==========================================================================
   FG Item Multi-Select Dropdown Logic
   ========================================================================== */
function updateFgUI() {
  const count = state.selectedFgs.size;
  const wrap = $('#fg-search-wrap');
  const badge = $('#fg-selected-badge');
  const input = $('#fg-search-input');
  const clearBtn = $('#fg-search-clear-btn');
  const headerStatus = $('#fg-header-status');

  if (wrap) wrap.classList.toggle('has-selection', count > 0);
  if (clearBtn) clearBtn.classList.toggle('visible', count > 0);

  if (badge) {
    if (count === 1) {
      badge.textContent = `1 Selected`;
      const first = state.selectedFgs.values().next().value;
      badge.title = `${first?.item}${first?.description ? ' — ' + first.description : ''}`;
    } else if (count > 1) {
      badge.textContent = `${count} Selected`;
      badge.title = Array.from(state.selectedFgs.keys()).join(', ');
    } else {
      badge.textContent = '';
      badge.title = '';
    }
  }

  if (input) {
    input.placeholder = count > 0 ? 'Search or add more FGs...' : 'Search FG item...';
  }

  if (headerStatus) {
    headerStatus.textContent = count > 0 ? `${count} selected` : 'Select FG items';
  }

  // Update check states in existing rendered options
  $$('#fg-dropdown-list .fg-option').forEach(opt => {
    const idx = Number(opt.dataset.idx);
    const item = fgItems[idx];
    if (item) {
      const isSelected = state.selectedFgs.has(item.item);
      opt.classList.toggle('selected', isSelected);
      opt.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    }
  });
}

function clearFgSelection(keepDropdownOpen = false) {
  state.selectedFgs.clear();
  const input = $('#fg-search-input');
  if (input) input.value = '';
  updateFgUI();
  updateActiveFiltersBar();
  if (!keepDropdownOpen) {
    closeFgDropdown();
  } else {
    // If kept open, fetch fresh suggestions for empty query so user can pick another FG
    fetchFgSuggestions('');
  }
}

function toggleFgItem(item) {
  if (!item || !item.item) return;
  if (state.selectedFgs.has(item.item)) {
    state.selectedFgs.delete(item.item);
  } else {
    state.selectedFgs.set(item.item, item);
  }
  updateFgUI();
  updateActiveFiltersBar();
  expandedGroups.clear();
  applyFilters(true);
}

function selectAllVisibleFgItems() {
  for (const item of fgItems) {
    if (item && item.item) {
      state.selectedFgs.set(item.item, item);
    }
  }
  updateFgUI();
  updateActiveFiltersBar();
  expandedGroups.clear();
  applyFilters(true);
}

function closeFgDropdown() {
  const dropdown = $('#fg-dropdown');
  if (dropdown) dropdown.classList.remove('open');
  const input = $('#fg-search-input');
  if (input) input.setAttribute('aria-expanded', 'false');
  fgFocusedIndex = -1;
}

function openFgDropdown() {
  const dropdown = $('#fg-dropdown');
  if (dropdown) dropdown.classList.add('open');
  const input = $('#fg-search-input');
  if (input) input.setAttribute('aria-expanded', 'true');
}

function highlightMatch(text, query) {
  if (!query) return escapeHtml(text);
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return escapeHtml(text);
  const before = text.slice(0, idx);
  const match = text.slice(idx, idx + query.length);
  const after = text.slice(idx + query.length);
  return `${escapeHtml(before)}<mark>${escapeHtml(match)}</mark>${escapeHtml(after)}`;
}

function renderFgDropdown(items, query) {
  fgItems = items;
  fgFocusedIndex = -1;
  const list = $('#fg-dropdown-list');
  if (!list) return;

  updateFgUI();

  if (!items.length) {
    list.innerHTML = `
      <div class="fg-dropdown-empty">
        <span class="empty-icon">🔍</span>
        ${query ? 'No FG items match "' + escapeHtml(query) + '"' : 'No FG items available'}
      </div>`;
    openFgDropdown();
    return;
  }

  list.innerHTML = items.map((fg, idx) => {
    const isSelected = state.selectedFgs.has(fg.item);
    return `
      <div class="fg-option${isSelected ? ' selected' : ''}" data-idx="${idx}" role="option" aria-selected="${isSelected ? 'true' : 'false'}">
        <span class="fg-checkbox"></span>
        <span class="fg-option-item">${highlightMatch(fg.item, query)}</span>
        <span class="fg-option-desc">${highlightMatch(fg.description || '', query)}</span>
        <span class="fg-option-count">${fg.count} job${fg.count !== 1 ? 's' : ''}</span>
      </div>
    `;
  }).join('');

  list.querySelectorAll('.fg-option').forEach(opt => {
    opt.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(opt.dataset.idx);
      if (fgItems[idx]) {
        toggleFgItem(fgItems[idx]);
      }
      $('#fg-search-input')?.focus();
    });
    opt.addEventListener('mouseenter', () => {
      fgFocusedIndex = Number(opt.dataset.idx);
      updateFgFocus();
    });
  });

  openFgDropdown();
}

function updateFgFocus() {
  const options = $$('#fg-dropdown-list .fg-option');
  options.forEach((opt, i) => {
    opt.classList.toggle('focused', i === fgFocusedIndex);
  });
  if (fgFocusedIndex >= 0 && options[fgFocusedIndex]) {
    options[fgFocusedIndex].scrollIntoView?.({ block: 'nearest' });
  }
}

async function fetchFgSuggestions(query) {
  try {
    const searchVal = $('#search-input')?.value?.trim() || '';
    const jobVal = $('#job-search-input')?.value?.trim() || '';
    const statusVal = $('#status-filter')?.value || 'all';

    // If no search input is typed, but an order is expanded on screen, scope to that order
    const effectiveSearch = searchVal || (expandedGroups.size === 1 ? Array.from(expandedGroups)[0] : '');

    const params = new URLSearchParams({ status: statusVal });
    if (effectiveSearch) params.set('search', effectiveSearch);
    if (jobVal) params.set('job', jobVal);
    if (query) params.set('q', query);
    const response = await fetch('/api/orders/fg-items?' + params, { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json();
    renderFgDropdown(data.items || [], query);
  } catch {
    // Silently fail
  }
}

function initEvents() {
  const searchInput = $('#search-input');
  const searchClearBtn = $('#search-clear-btn');
  const jobSearchInput = $('#job-search-input');
  const jobSearchClearBtn = $('#job-search-clear-btn');

  searchInput?.addEventListener('input', () => {
    expandedGroups.clear();
    searchClearBtn?.classList?.toggle?.('visible', Boolean(searchInput.value));
    applyFilters();
  });

  searchInput?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyFilters(true);
    }
  });

  searchClearBtn?.addEventListener('click', () => {
    if (searchInput) searchInput.value = '';
    searchClearBtn?.classList?.remove?.('visible');
    searchInput?.focus();
    expandedGroups.clear();
    applyFilters(true);
  });

  jobSearchInput?.addEventListener('input', () => {
    expandedGroups.clear();
    jobSearchClearBtn?.classList?.toggle?.('visible', Boolean(jobSearchInput.value));
    applyFilters();
  });

  jobSearchInput?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyFilters(true);
    }
  });

  jobSearchClearBtn?.addEventListener('click', () => {
    if (jobSearchInput) jobSearchInput.value = '';
    jobSearchClearBtn?.classList?.remove?.('visible');
    jobSearchInput?.focus();
    expandedGroups.clear();
    applyFilters(true);
  });

  // Status dropdown filter
  $('#status-filter')?.addEventListener('change', () => {
    expandedGroups.clear();
    syncFilterUI($('#status-filter').value);
    applyFilters(true);
  });

  // Quick filter chips
  $$('.chip-filter').forEach(chip => {
    chip.addEventListener('click', () => {
      const val = chip.dataset.val;
      expandedGroups.clear();
      syncFilterUI(val);
      applyFilters(true);
    });
  });

  // Stat card click-to-filter
  $$('.stat-card').forEach(card => {
    const handleCardClick = () => {
      const status = card.dataset.status;
      expandedGroups.clear();
      syncFilterUI(status);
      applyFilters(true);
    };
    card.addEventListener('click', handleCardClick);
    card.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleCardClick();
      }
    });
  });

  // FG item multi-select searchable dropdown
  const fgInput = $('#fg-search-input');
  const fgClearBtn = $('#fg-search-clear-btn');
  const fgSelectAllBtn = $('#fg-select-all-btn');
  const fgHeaderClearBtn = $('#fg-clear-btn');

  fgInput?.addEventListener('focus', () => {
    const query = fgInput.value?.trim() || '';
    fetchFgSuggestions(query);
  });

  fgInput?.addEventListener('click', () => {
    const dropdown = $('#fg-dropdown');
    if (!dropdown?.classList.contains('open')) {
      const query = fgInput.value?.trim() || '';
      fetchFgSuggestions(query);
    }
  });

  fgInput?.addEventListener('input', () => {
    clearTimeout(fgSearchTimer);
    const query = fgInput.value?.trim() || '';
    fgSearchTimer = setTimeout(() => {
      fetchFgSuggestions(query);
    }, 200);
  });

  fgInput?.addEventListener('keydown', (e) => {
    const options = $$('#fg-dropdown-list .fg-option');
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      fgFocusedIndex = Math.min(fgFocusedIndex + 1, options.length - 1);
      updateFgFocus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      fgFocusedIndex = Math.max(fgFocusedIndex - 1, 0);
      updateFgFocus();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (fgFocusedIndex >= 0 && fgItems[fgFocusedIndex]) {
        toggleFgItem(fgItems[fgFocusedIndex]);
      } else if (options.length > 0 && fgItems[0]) {
        toggleFgItem(fgItems[0]);
      }
    } else if (e.key === 'Escape') {
      closeFgDropdown();
      fgInput.blur();
    }
  });

  fgClearBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    clearFgSelection(true);
    fgInput?.focus();
    expandedGroups.clear();
    applyFilters(true);
  });

  fgSelectAllBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    selectAllVisibleFgItems();
    fgInput?.focus();
  });

  fgHeaderClearBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    clearFgSelection(true);
    fgInput?.focus();
    expandedGroups.clear();
    applyFilters(true);
  });

  // Close FG dropdown on outside click
  document.addEventListener('pointerdown', (e) => {
    const wrap = $('#fg-search-wrap');
    if (wrap && !wrap.contains(e.target)) {
      closeFgDropdown();
    }
  });

  // Clear filters button
  $('#clear-filters')?.addEventListener('click', () => {
    if (searchInput) searchInput.value = '';
    searchClearBtn?.classList?.remove?.('visible');
    if (jobSearchInput) jobSearchInput.value = '';
    jobSearchClearBtn?.classList?.remove?.('visible');
    clearFgSelection();
    expandedGroups.clear();
    syncFilterUI('all');
    applyFilters(true);
  });

  // Active filter tags reset button
  $('#btn-clear-tags')?.addEventListener('click', () => {
    $('#clear-filters')?.click?.();
  });

  // Single Excel Export Button (on table header)
  $('#table-export-excel-btn')?.addEventListener('click', () => {
    exportToExcel();
  });

  $('#export-excel-modal-btn')?.addEventListener('click', () => {
    exportToExcel();
  });

  // Print Report Button
  $('#print-report-btn')?.addEventListener('click', () => {
    openPrintPreview();
  });

  $('#do-print-btn')?.addEventListener('click', () => {
    if (typeof window !== 'undefined') window.print();
  });

  $('#close-print-dialog')?.addEventListener('click', () => {
    $('#print-dialog')?.close();
  });

  // Refresh & Pagination
  $('#refresh-button')?.addEventListener('click', () => loadOrders(state.page, true));
  $('#previous-page')?.addEventListener('click', () => { if (!state.loading && state.page > 1) loadOrders(state.page - 1); });
  $('#next-page')?.addEventListener('click', () => { if (!state.loading && state.page * state.pageSize < state.total) loadOrders(state.page + 1); });

  // Dialog handling
  $('#close-dialog')?.addEventListener('click', () => { cancelDetails(); $('#detail-dialog')?.close(); });
  $('#detail-dialog')?.addEventListener('close', cancelDetails);
  $('#detail-dialog')?.addEventListener('click', event => {
    if (event.target === $('#detail-dialog')) {
      cancelDetails();
      $('#detail-dialog').close();
    }
  });

  $('#print-dialog')?.addEventListener('click', event => {
    if (event.target === $('#print-dialog')) {
      $('#print-dialog').close();
    }
  });

  // Keyboard navigation
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', e => {
      if (e.key === '/' && document.activeElement !== searchInput && document.activeElement !== jobSearchInput && document.activeElement !== fgInput && !$('#detail-dialog')?.open && !$('#print-dialog')?.open) {
        e.preventDefault();
        searchInput?.focus();
        searchInput?.select();
      }
      if (e.key === 'Escape') {
        if ($('#detail-dialog')?.open) {
          cancelDetails();
          $('#detail-dialog').close();
        }
        if ($('#print-dialog')?.open) {
          $('#print-dialog').close();
        }
      }
    });
  }
}

// Bootstrap
initTheme();
initEvents();
loadOrders();
