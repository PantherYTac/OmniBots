/**
 * OmniBots Client Runtime: Lucide 1.5px Icons, Toast Notifications,
 * Global Floating Dirty-State Save Bar, Sidebar Drawer, & Fleet Switcher.
 */

function refreshIcons() {
  if (window.lucide) {
    window.lucide.createIcons({
      attrs: { 'stroke-width': 1.75 }
    });
  }
}

function prefersReducedMotion() {
  try {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * Sliding Sidebar Active Indicator Pill
 */
function initSidebarSlidingPill() {
  const nav = document.querySelector('#app-sidebar nav');
  if (!nav) return;

  let pill = document.getElementById('sidebar-active-pill');
  if (!pill) {
    pill = document.createElement('div');
    pill.id = 'sidebar-active-pill';
    nav.prepend(pill);
  }

  const activeLink = nav.querySelector('.theme-nav-active');
  const links = nav.querySelectorAll('a.theme-nav-link');
  links.forEach(a => a.classList.add('is-pill-tracked'));

  const measureInNav = (el) => {
    const navRect = nav.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    return {
      y: Math.round(elRect.top - navRect.top + nav.scrollTop),
      h: Math.round(elRect.height)
    };
  };

  if (activeLink) {
    const target = measureInNav(activeLink);
    let prevY = null;
    let prevH = target.h;
    try {
      const savedY = sessionStorage.getItem('omnibots_nav_pill_y');
      const savedH = sessionStorage.getItem('omnibots_nav_pill_h');
      if (savedY !== null) prevY = parseFloat(savedY);
      if (savedH !== null) prevH = parseFloat(savedH);
    } catch {}

    if (prevY !== null && !prefersReducedMotion()) {
      pill.style.transition = 'none';
      pill.style.height = `${prevH}px`;
      pill.style.transform = `translate3d(0, ${prevY}px, 0)`;
      pill.style.opacity = '1';
      void pill.offsetHeight;
      pill.style.transition = '';
      requestAnimationFrame(() => {
        pill.style.height = `${target.h}px`;
        pill.style.transform = `translate3d(0, ${target.y}px, 0)`;
      });
    } else {
      pill.style.height = `${target.h}px`;
      pill.style.transform = `translate3d(0, ${target.y}px, 0)`;
      pill.style.opacity = '1';
    }

    try {
      sessionStorage.setItem('omnibots_nav_pill_y', String(target.y));
      sessionStorage.setItem('omnibots_nav_pill_h', String(target.h));
    } catch {}
  }

  links.forEach(link => {
    link.addEventListener('click', () => {
      if (prefersReducedMotion()) return;
      const pos = measureInNav(link);
      pill.style.opacity = '1';
      pill.style.height = `${pos.h}px`;
      pill.style.transform = `translate3d(0, ${pos.y}px, 0)`;
      try {
        sessionStorage.setItem('omnibots_nav_pill_y', String(pos.y));
        sessionStorage.setItem('omnibots_nav_pill_h', String(pos.h));
      } catch {}
    });
  });
}

/**
 * Staggered Entrance (30ms increments) for Grid Cards & Table Rows
 */
function applyStaggeredEntrances() {
  if (prefersReducedMotion()) return;
  document.querySelectorAll('main .grid > .surface-card, main .stagger-group > *').forEach((el, idx) => {
    el.style.setProperty('--stagger-index', Math.min(idx, 10));
    el.classList.add('stagger-item');
  });
  document.querySelectorAll('main tbody tr').forEach((tr, idx) => {
    tr.style.setProperty('--stagger-index', Math.min(idx, 12));
    tr.classList.add('stagger-item');
  });
}

/**
 * Cursor-Tracking Radial Spotlight Border Highlights on Dashboard Overview & Fleet Cards
 */
function initSpotlightCards() {
  const cards = document.querySelectorAll('main .grid > .surface-card, main .spotlight-card');
  if (!cards.length || prefersReducedMotion()) return;

  cards.forEach(card => {
    card.classList.add('spotlight-card');
    let rafId = null;
    card.addEventListener('pointermove', (e) => {
      if (rafId) return;
      const clientX = e.clientX;
      const clientY = e.clientY;
      rafId = requestAnimationFrame(() => {
        const rect = card.getBoundingClientRect();
        card.style.setProperty('--mouse-x', `${Math.round(clientX - rect.left)}px`);
        card.style.setProperty('--mouse-y', `${Math.round(clientY - rect.top)}px`);
        rafId = null;
      });
    }, { passive: true });
    card.addEventListener('pointerleave', () => {
      card.style.removeProperty('--mouse-x');
      card.style.removeProperty('--mouse-y');
    });
  });
}

/**
 * Smooth Count-Up Metric Animation for [data-countup] Elements
 */
function animateStatCounters() {
  const els = document.querySelectorAll('[data-countup]');
  if (!els.length || prefersReducedMotion()) return;

  els.forEach(el => {
    const target = Number(el.getAttribute('data-countup'));
    if (!Number.isFinite(target) || target <= 0) return;
    const prefix = el.getAttribute('data-prefix') || '';
    const suffix = el.getAttribute('data-suffix') || '';
    const formatLocale = el.getAttribute('data-locale') !== 'false';
    const duration = 420;
    const startTime = performance.now();

    function step(now) {
      const progress = Math.min(1, (now - startTime) / duration);
      // easeOutExpo-like curve
      const eased = 1 - Math.pow(1 - progress, 3);
      const current = Math.round(target * eased);
      const textVal = formatLocale ? current.toLocaleString() : String(current);
      el.textContent = `${prefix}${textVal}${suffix}`;
      if (progress < 1) {
        requestAnimationFrame(step);
      } else {
        el.textContent = `${prefix}${formatLocale ? target.toLocaleString() : target}${suffix}`;
      }
    }
    requestAnimationFrame(step);
  });
}

function showToast(message, type = 'success') {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    document.body.appendChild(container);
  }

  const iconName = type === 'success'
    ? 'check-circle-2'
    : (type === 'warning' ? 'alert-triangle' : 'alert-circle');
  const iconColor = type === 'success'
    ? 'text-[#10B981]'
    : (type === 'warning' ? 'text-[#F59E0B]' : 'text-[#EF4444]');

  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;

  const iconEl = document.createElement('i');
  iconEl.setAttribute('data-lucide', iconName);
  iconEl.className = `w-4 h-4 flex-shrink-0 ${iconColor}`;

  const textEl = document.createElement('span');
  textEl.className = 'text-[var(--text-primary)]';
  textEl.textContent = message;

  toast.appendChild(iconEl);
  toast.appendChild(textEl);
  container.appendChild(toast);
  refreshIcons();

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(12px)';
    toast.style.transition = 'all 180ms ease';
    setTimeout(() => toast.remove(), 200);
  }, 4000);
}

// Sidebar Mobile Drawer Controls
function openSidebarDrawer() {
  const sidebar = document.getElementById('app-sidebar');
  const backdrop = document.getElementById('sidebar-backdrop');
  if (sidebar) sidebar.classList.remove('-translate-x-full');
  if (backdrop) backdrop.classList.remove('hidden');
}

function closeSidebarDrawer() {
  const sidebar = document.getElementById('app-sidebar');
  const backdrop = document.getElementById('sidebar-backdrop');
  if (sidebar) sidebar.classList.add('-translate-x-full');
  if (backdrop) backdrop.classList.add('hidden');
}

// Switch active managed bot in Sidebar Bot Switcher
async function switchFleetBot(botId) {
  try {
    await fetch('/api/fleet/select-bot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botId })
    });
    window.location.reload();
  } catch {
    showToast('Failed to switch active bot.', 'error');
  }
}

// Dismissible Aim Setu Top Notice Banner
function dismissAimSetuBanner() {
  const banner = document.getElementById('aimsetu-top-banner');
  if (banner) banner.classList.add('hidden');
  try {
    localStorage.setItem('omnibots_aimsetu_banner_dismissed', '1');
  } catch {}
}

// Global Dirty-State Form Serializer
function serializeFormState(form) {
  const state = {};
  const elements = form.querySelectorAll('input, select, textarea');
  elements.forEach((el, idx) => {
    if (!el.name && !el.id) return;
    const key = el.name ? `${el.name}__${idx}` : `__id_${el.id}`;
    if (el.type === 'checkbox') {
      state[key] = el.checked;
    } else if (el.type === 'radio') {
      if (el.checked) state[`radio_${el.name}`] = el.value;
    } else {
      state[key] = el.value;
    }
  });
  return JSON.stringify(state);
}

function captureFormSnapshot(form) {
  const snapshot = [];
  form.querySelectorAll('input, select, textarea').forEach((el) => {
    snapshot.push({
      el,
      type: el.type,
      checked: el.checked,
      value: el.value
    });
  });
  form._initialSnapshot = snapshot;
  form._initialSerialized = serializeFormState(form);
}

function restoreFormSnapshot(form) {
  if (!form._initialSnapshot) return;
  form._initialSnapshot.forEach(item => {
    if (item.type === 'checkbox' || item.type === 'radio') {
      item.el.checked = item.checked;
    } else {
      item.el.value = item.value;
    }
    item.el.dispatchEvent(new Event('change', { bubbles: true }));
    item.el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submitAjaxForm(form) {
  const action = form.getAttribute('action');
  const submitBtn = form.querySelector('button[type="submit"]');
  const barSaveBtn = document.getElementById('dirty-bar-save-btn');
  const origBtnHtml = submitBtn ? submitBtn.innerHTML : null;
  const origBarHtml = barSaveBtn ? barSaveBtn.innerHTML : null;

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i><span>Saving...</span>';
  }
  if (barSaveBtn) {
    barSaveBtn.disabled = true;
    barSaveBtn.innerHTML = '<i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin"></i><span>Saving...</span>';
  }
  refreshIcons();

  const formData = new FormData(form);
  const data = {};
  const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype']);

  formData.forEach((value, key) => {
    let parsedVal = value;
    if (value === 'on') parsedVal = true;
    else if (value === 'false') parsedVal = false;

    if (key.endsWith('[]')) {
      const cleanKey = key.slice(0, -2);
      if (forbiddenKeys.has(cleanKey)) return;
      if (!data[cleanKey]) data[cleanKey] = [];
      data[cleanKey].push(value);
    } else {
      const bracketMatch = key.match(/^([^[\]]+)\[([^[\]]+)\]$/);
      if (bracketMatch) {
        const [, parentKey, childKey] = bracketMatch;
        if (forbiddenKeys.has(parentKey) || forbiddenKeys.has(childKey)) return;
        if (!data[parentKey] || typeof data[parentKey] !== 'object' || Array.isArray(data[parentKey])) {
          data[parentKey] = {};
        }
        data[parentKey][childKey] = parsedVal;
      } else {
        if (forbiddenKeys.has(key)) return;
        data[key] = parsedVal;
      }
    }
  });

  form.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    if (!cb.checked && cb.name && !cb.name.endsWith('[]')) {
      data[cb.name] = false;
    }
  });

  try {
    const res = await fetch(action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });

    const json = await res.json();
    if (res.ok && json.success) {
      showToast(json.message || 'Changes saved.', 'success');
      captureFormSnapshot(form);
      updateDirtyBarState();
    } else {
      showToast(json.error || 'Failed to save settings.', 'error');
    }
  } catch (err) {
    showToast('Network error while saving settings.', 'error');
  } finally {
    if (submitBtn && origBtnHtml !== null) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = origBtnHtml;
    }
    if (barSaveBtn && origBarHtml !== null) {
      barSaveBtn.disabled = false;
      barSaveBtn.innerHTML = origBarHtml;
    }
    refreshIcons();
  }
}

let trackedAjaxForms = [];

function updateDirtyBarState() {
  const bar = document.getElementById('dirty-save-bar');
  if (!bar) return;

  const anyDirty = trackedAjaxForms.some(form => serializeFormState(form) !== form._initialSerialized);
  if (anyDirty) {
    bar.classList.add('visible');
  } else {
    bar.classList.remove('visible');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  refreshIcons();
  initSidebarSlidingPill();
  applyStaggeredEntrances();
  initSpotlightCards();
  animateStatCounters();

  // Check Aim Setu top notice banner dismissal preference
  try {
    if (localStorage.getItem('omnibots_aimsetu_banner_dismissed') === '1') {
      const banner = document.getElementById('aimsetu-top-banner');
      if (banner) banner.classList.add('hidden');
    }
  } catch {}

  // Initialize Dirty-State Tracking on all .ajax-save-form forms
  trackedAjaxForms = Array.from(document.querySelectorAll('.ajax-save-form'));
  trackedAjaxForms.forEach(form => {
    captureFormSnapshot(form);

    form.addEventListener('input', updateDirtyBarState);
    form.addEventListener('change', updateDirtyBarState);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      await submitAjaxForm(form);
    });
  });

  const discardBtn = document.getElementById('dirty-bar-discard-btn');
  const saveBtn = document.getElementById('dirty-bar-save-btn');

  if (discardBtn) {
    discardBtn.addEventListener('click', () => {
      trackedAjaxForms.forEach(form => restoreFormSnapshot(form));
      updateDirtyBarState();
      showToast('Unsaved changes discarded.', 'warning');
    });
  }

  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      const dirtyForms = trackedAjaxForms.filter(form => serializeFormState(form) !== form._initialSerialized);
      for (const form of dirtyForms) {
        await submitAjaxForm(form);
      }
    });
  }

  syncQuickThemeUI();
  document.addEventListener('click', (e) => {
    const root = document.getElementById('quick-theme-root');
    const pop = document.getElementById('quick-theme-popover');
    if (root && pop && !root.contains(e.target)) {
      pop.classList.add('hidden');
    }
  });
});

function syncQuickThemeUI() {
  if (!window.OmniTheme) return;
  const { mode, accent } = window.OmniTheme.getCurrent();
  document.querySelectorAll('[data-quick-mode]').forEach(btn => {
    const active = btn.getAttribute('data-quick-mode') === mode;
    btn.className = active
      ? 'px-2 py-1 rounded text-[11px] font-semibold flex items-center justify-center gap-1 bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--border-subtle)]'
      : 'px-2 py-1 rounded text-[11px] font-medium flex items-center justify-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-transparent';
  });
  document.querySelectorAll('[data-quick-accent]').forEach(btn => {
    const hex = btn.getAttribute('data-quick-accent').toUpperCase();
    const active = hex === accent.toUpperCase();
    btn.style.borderColor = active ? 'var(--text-primary)' : 'transparent';
    btn.style.boxShadow = active ? '0 0 0 2px var(--accent-soft)' : 'none';
  });
}

function toggleQuickThemePopover(e) {
  if (e) e.stopPropagation();
  const pop = document.getElementById('quick-theme-popover');
  if (!pop) return;
  pop.classList.toggle('hidden');
  syncQuickThemeUI();
  refreshIcons();
}

async function persistThemeToServer(mode, accentPreset, accentColor) {
  try {
    await fetch('/api/settings/theme', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, accentPreset, accentColor })
    });
  } catch {}
}

function setQuickThemeMode(mode) {
  if (!window.OmniTheme) return;
  const { accent } = window.OmniTheme.getCurrent();
  const res = window.OmniTheme.apply(mode, accent, true);
  syncQuickThemeUI();
  document.dispatchEvent(new CustomEvent('omnitheme:changed', { detail: { mode, accent: res.palette.hex } }));
  persistThemeToServer(mode, undefined, res.palette.hex);
}

function setQuickAccent(preset, hex) {
  if (!window.OmniTheme) return;
  const { mode } = window.OmniTheme.getCurrent();
  const res = window.OmniTheme.apply(mode, hex, true);
  syncQuickThemeUI();
  document.dispatchEvent(new CustomEvent('omnitheme:changed', { detail: { mode, accentPreset: preset, accent: res.palette.hex } }));
  persistThemeToServer(mode, preset, res.palette.hex);
}
