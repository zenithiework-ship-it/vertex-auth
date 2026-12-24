(function () {
  'use strict';
  var state = { skins: [], query: '', category: '', model: 'all' };
  var grid = document.getElementById('skin-grid');
  var recGrid = document.getElementById('recommended-grid');
  var chips = document.getElementById('category-chips');
  var input = document.getElementById('skin-search');
  var modelSel = document.getElementById('skin-model');
  var empty = document.getElementById('skin-empty');
  var count = document.getElementById('skin-count');
  var modal = document.getElementById('skin-modal');

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }

  function cardHtml(s) {
    var tags = (s.categories || []).slice(0, 4).map(function (c) { return '<span class="tag">' + esc(c) + '</span>'; }).join('');
    return '<article class="skin-card" tabindex="0" data-id="' + esc(s.id) + '">' +
      '<div class="skin-card-stage"><img src="' + esc(s.image) + '" alt="Скин ' + esc(s.title) + '" loading="lazy"></div>' +
      '<div class="skin-card-meta"><span class="skin-card-name">' + esc(s.title) + '</span>' +
      '<span class="chip">' + (s.model === 'slim' ? 'Slim' : 'Classic') + '</span>' +
      '<div class="skin-card-tags">' + tags + '</div></div></article>';
  }

  function matches(s) {
    var q = state.query.trim().toLowerCase();
    var okModel = state.model === 'all' || s.model === state.model;
    var okCat = !state.category || (s.categories || []).indexOf(state.category) !== -1;
    if (!okModel || !okCat) return false;
    if (!q) return true;
    var hay = [s.title, s.model].concat(s.categories || []).join(' ').toLowerCase();
    return q.split(/\s+/).every(function (part) { return hay.indexOf(part) !== -1; });
  }

  function render() {
    var list = state.skins.filter(matches);
    grid.innerHTML = list.map(cardHtml).join('');
    empty.hidden = list.length !== 0;
    count.textContent = list.length + ' ' + plural(list.length, ['скин', 'скина', 'скинов']);
    Array.prototype.forEach.call(grid.querySelectorAll('.skin-card'), bindCard);
  }

  function plural(n, forms) {
    var n10 = n % 10, n100 = n % 100;
    if (n10 === 1 && n100 !== 11) return forms[0];
    if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return forms[1];
    return forms[2];
  }

  function bindCard(el) {
    el.addEventListener('click', function () { openModal(el.getAttribute('data-id')); });
    el.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openModal(el.getAttribute('data-id')); } });
  }

  function openModal(id) {
    var s = state.skins.find(function (x) { return x.id === id; });
    if (!s) return;
    document.getElementById('modal-image').src = s.image;
    document.getElementById('modal-image').alt = 'Превью скина ' + s.title;
    document.getElementById('modal-title').textContent = s.title;
    document.getElementById('modal-chips').innerHTML = (s.categories || []).map(function (c) { return '<span class="chip">' + esc(c) + '</span>'; }).join('');
    document.getElementById('modal-model').textContent = 'Модель: ' + (s.model === 'slim' ? 'Slim (тонкие руки)' : 'Classic (стандартная)');
    var src = document.getElementById('modal-source');
    src.href = s.source || '#';
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function closeModal() {
    modal.hidden = true;
    document.body.style.overflow = '';
  }

  function initCats() {
    var set = {};
    state.skins.forEach(function (s) { (s.categories || []).forEach(function (c) { set[c] = (set[c] || 0) + 1; }); });
    var cats = Object.keys(set).sort(function (a, b) { return set[b] - set[a]; });
    chips.innerHTML = '<button class="chip-btn is-active" type="button" data-cat="">Все</button>' +
      cats.map(function (c) { return '<button class="chip-btn" type="button" data-cat="' + esc(c) + '">' + esc(c) + '</button>'; }).join('');
    Array.prototype.forEach.call(chips.querySelectorAll('.chip-btn'), function (btn) {
      btn.addEventListener('click', function () {
        state.category = btn.getAttribute('data-cat');
        Array.prototype.forEach.call(chips.querySelectorAll('.chip-btn'), function (b) { b.classList.toggle('is-active', b === btn); });
        render();
      });
    });
  }

  function init() {
    fetch('skins.json', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (data) {
      state.skins = data;
      recGrid.innerHTML = data.filter(function (s) { return s.recommended; }).map(cardHtml).join('');
      Array.prototype.forEach.call(recGrid.querySelectorAll('.skin-card'), bindCard);
      initCats();
      render();
    }).catch(function () {
      grid.innerHTML = '';
      empty.hidden = false;
      empty.querySelector('p').textContent = 'Не удалось загрузить каталог скинов. Обновите страницу.';
    });
    input.addEventListener('input', function () { state.query = input.value; render(); });
    modelSel.addEventListener('change', function () { state.model = modelSel.value; render(); });
    document.getElementById('skin-search-btn').addEventListener('click', function () { state.query = input.value; render(); });
    document.getElementById('skin-reset').addEventListener('click', function () {
      input.value = ''; state.query = ''; state.category = ''; state.model = 'all'; modelSel.value = 'all';
      Array.prototype.forEach.call(chips.querySelectorAll('.chip-btn'), function (b) { b.classList.toggle('is-active', b.getAttribute('data-cat') === ''); });
      render();
    });
    document.querySelectorAll('[data-close-modal]').forEach(function (el) { el.addEventListener('click', closeModal); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !modal.hidden) closeModal(); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();