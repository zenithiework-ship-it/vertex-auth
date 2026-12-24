(function () {
  'use strict';
  var state = { skins: [], page: 1, perPage: 24, total: 0, query: '', category: '', model: 'all', loading: false };
  var grid = document.getElementById('skin-grid');
  var recGrid = document.getElementById('recommended-grid');
  var chips = document.getElementById('category-chips');
  var input = document.getElementById('skin-search');
  var modelSel = document.getElementById('skin-model');
  var empty = document.getElementById('skin-empty');
  var count = document.getElementById('skin-count');
  var moreBtn = document.getElementById('skin-more');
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
    moreBtn.hidden = state.skins.length >= state.total || state.loading;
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
    var stage = document.getElementById('modal-3d');
    if (stage) {
      stage.innerHTML = '<canvas id="skin-3d-canvas" width="320" height="320"></canvas>';
      try { initSkin3D(s.image, s.model || 'classic'); } catch (e) { stage.innerHTML = '<p class="muted">3D-превью недоступно.</p>'; }
    }
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function closeModal() {
    modal.hidden = true;
    document.body.style.overflow = '';
  }

  function initSkin3D(imageUrl, model) {
    var canvas = document.getElementById('skin-3d-canvas');
    if (!canvas || typeof THREE === 'undefined') return;
    var scene = new THREE.Scene();
    var camera = new THREE.PerspectiveCamera(45, 1,0.1, 1000);
    camera.position.set(0, 1.6, 3.2);
    var renderer = new THREE.WebGLRenderer({ canvas: canvas, alpha: true, antialias: true });
    renderer.setSize(320, 320);
    var light = new THREE.DirectionalLight(0xffffff,1.2);
    light.position.set(2, 4, 3);
    scene.add(light);
    scene.add(new THREE.AmbientLight(0x888888, 0.6));
    var tex = new THREE.TextureLoader().load(imageUrl);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    var material = new THREE.MeshBasicMaterial({ map: tex, transparent: true });
    var box = new THREE.BoxGeometry(1, 2, 0.5);
    var mesh = new THREE.Mesh(box, material);
    scene.add(mesh);
    var animate = function () {
      requestAnimationFrame(animate);
      mesh.rotation.y +=005;
      renderer.render(scene, camera);
    };
    animate();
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

  function loadSkins(append) {
    if (state.loading) return;
    state.loading = true;
    moreBtn.hidden = true;
    fetch('skins.json', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (data) {
      var allSkins = data.skins || [];
      var q = state.query.trim().toLowerCase();
      var filtered = allSkins.filter(function (s) {
        var okModel = state.model === 'all' || s.model === state.model;
        var okCat = !state.category || (s.categories || []).indexOf(state.category) !== -1;
        if (!okModel || !okCat) return false;
        if (!q) return true;
        var hay = [s.title, s.model].concat(s.categories || []).join(' ').toLowerCase();
        return q.split(/\s+/).every(function (part) { return hay.indexOf(part) !== -1; });
      });
      state.total = filtered.length;
      var start = 0;
      var end = state.page * state.perPage;
      state.skins = filtered.slice(start, end);
      if (!append || state.page === 1) {
        var recs = allSkins.filter(function (s) { return s.recommended; });
        recGrid.innerHTML = recs.map(cardHtml).join('');
        Array.prototype.forEach.call(recGrid.querySelectorAll('.skin-card'), bindCard);
        initCats(allSkins);
      }
      renderList(filtered);
      state.loading = false;
      moreBtn.hidden = state.skins.length >= filtered.length;
    }).catch(function () {
      grid.innerHTML = '';
      empty.hidden = false;
      empty.querySelector('p').textContent = 'Не удалось загрузить каталог скинов. Обновите страницу.';
      state.loading = false;
    });
  }

  function renderList(filtered) {
    grid.innerHTML = state.skins.map(cardHtml).join('');
    empty.hidden = filtered.length !== 0;
    count.textContent = filtered.length + ' ' + plural(filtered.length, ['скин', 'скина', 'скинов']);
    Array.prototype.forEach.call(grid.querySelectorAll('.skin-card'), bindCard);
    moreBtn.hidden = state.skins.length >= filtered.length || state.loading;
  }

  function initCats(allSkins) {
    var set = {};
    allSkins.forEach(function (s) { (s.categories || []).forEach(function (c) { set[c] = (set[c] || 0) + 1; }); });
    var cats = Object.keys(set).sort(function (a, b) { return set[b] - set[a]; });
    chips.innerHTML = '<button class="chip-btn is-active" type="button" data-cat="">Все</button>' +
      cats.map(function (c) { return '<button class="chip-btn" type="button" data-cat="' + esc(c) + '">' + esc(c) + '</button>'; }).join('');
    Array.prototype.forEach.call(chips.querySelectorAll('.chip-btn'), function (btn) {
      btn.addEventListener('click', function () {
        state.category = btn.getAttribute('data-cat');
        state.page = 1;
        Array.prototype.forEach.call(chips.querySelectorAll('.chip-btn'), function (b) { b.classList.toggle('is-active', b === btn); });
        loadSkins(false);
      });
    });
  }

  function init() {
    loadSkins(false);
    input.addEventListener('input', function () { state.query = input.value; state.page = 1; loadSkins(false); });
    modelSel.addEventListener('change', function () { state.model = modelSel.value; state.page = 1; loadSkins(false); });
    document.getElementById('skin-search-btn').addEventListener('click', function () { state.query = input.value; state.page = 1; loadSkins(false); });
    document.getElementById('skin-reset').addEventListener('click', function () {
      input.value = ''; state.query = ''; state.category = ''; state.model = 'all'; modelSel.value = 'all'; state.page = 1;
      Array.prototype.forEach.call(chips.querySelectorAll('.chip-btn'), function (b) { b.classList.toggle('is-active', b.getAttribute('data-cat') === ''); });
      loadSkins(false);
    });
    moreBtn.addEventListener('click', function () { state.page++; loadSkins(true); });
    document.querySelectorAll('[data-close-modal]').forEach(function (el) { el.addEventListener('click', closeModal); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !modal.hidden) closeModal(); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();