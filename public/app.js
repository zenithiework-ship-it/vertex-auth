(function () {
  'use strict';

  var BASE = 16;
  var WIDTH = 16 * BASE;
  var HEIGHT = 32 * BASE;

  function drawRegion(ctx, image, sx, sy, sw, sh, dx, dy, dw, dh) {
    ctx.drawImage(image, sx, sy, sw, sh, Math.round(dx * BASE), Math.round(dy * BASE), Math.round(dw * BASE), Math.round(dh * BASE));
  }

  function drawMirroredRegion(ctx, image, sx, sy, sw, sh, dx, dy) {
    var off = document.createElement('canvas');
    off.width = sw * BASE;
    off.height = sh * BASE;
    var offCtx = off.getContext('2d');
    offCtx.imageSmoothingEnabled = false;
    offCtx.drawImage(image, sx, sy, sw, sh, 0, 0, off.width, off.height);
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.translate(Math.round((dx + sw) * BASE), Math.round(dy * BASE));
    ctx.scale(-1, 1);
    ctx.drawImage(off, 0, 0);
    ctx.restore();
  }

  function drawSkin(canvas, image, model) {
    var ctx = canvas.getContext('2d');
    if (!ctx) return false;
    var width = image.naturalWidth || image.width;
    var height = image.naturalHeight || image.height;
    if (width !== 64 || (height !== 64 && height !== 32)) return false;

    var slim = model === 'slim';
    var armW = slim ? 3 : 4;
    var hasOverlay = height === 64;

    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    ctx.imageSmoothingEnabled = false;

    var bodyX = 4;
    var leftArmX = 12;
    var rightArmX = bodyX - armW;

    drawRegion(ctx, image, 4, 20, 4, 12, bodyX, 20, 4, 12);
    drawRegion(ctx, image, 8, 20, 4, 12, 8, 20, 4, 12);
    if (hasOverlay) {
      drawRegion(ctx, image, 4, 36, 4, 12, bodyX, 20, 4, 12);
      drawRegion(ctx, image, 4, 52, 4, 12, 8, 20, 4, 12);
    }

    drawRegion(ctx, image, 44, 20, armW, 12, rightArmX, 8, armW, 12);
    if (hasOverlay) {
      drawRegion(ctx, image, 44, 36, armW, 12, rightArmX, 8, armW, 12);
    }

    if (hasOverlay) {
      drawRegion(ctx, image, 36, 52, armW, 12, leftArmX, 8, armW, 12);
      drawRegion(ctx, image, 52, 52, armW, 12, leftArmX, 8, armW, 12);
    } else {
      drawMirroredRegion(ctx, image, 44, 20, armW, 12, leftArmX, 8);
    }

    drawRegion(ctx, image, 20, 20, 8, 12, bodyX, 8, 8, 12);
    if (hasOverlay) {
      drawRegion(ctx, image, 20, 36, 8, 12, bodyX, 8, 8, 12);
    }

    drawRegion(ctx, image, 8, 8, 8, 8, bodyX, 0, 8, 8);
    if (hasOverlay) {
      drawRegion(ctx, image, 40, 8, 8, 8, bodyX, 0, 8, 8);
    }
    return true;
  }

  function initPreview() {
    var canvas = document.getElementById('skin-preview');
    if (!canvas) return;
    var empty = document.getElementById('skin-preview-empty');
    var url = canvas.getAttribute('data-skin-url') || '';
    var model = canvas.getAttribute('data-model') === 'slim' ? 'slim' : 'classic';
    var hasSkin = canvas.getAttribute('data-has-skin') === '1';

    function showEmpty(message) {
      canvas.hidden = true;
      if (empty) {
        empty.hidden = false;
        if (message) empty.textContent = message;
      }
    }

    if (!hasSkin || !url) {
      showEmpty('');
      return;
    }

    var image = new Image();
    image.onload = function () {
      var ok = false;
      try { ok = drawSkin(canvas, image, model); } catch (err) { ok = false; }
      if (!ok) {
        showEmpty('Не удалось построить предпросмотр: файл скина имеет неожиданный размер.');
        return;
      }
      canvas.hidden = false;
      if (empty) empty.hidden = true;
    };
    image.onerror = function () {
      showEmpty('Не удалось загрузить файл скина для предпросмотра.');
    };
    image.src = url;
  }

  function drawFace(canvas, image) {
    var width = image.naturalWidth || image.width;
    var height = image.naturalHeight || image.height;
    if (width !== 64 || (height !== 64 && height !== 32)) return false;
    var ctx = canvas.getContext('2d');
    if (!ctx) return false;
    var size = canvas.width;
    ctx.clearRect(0, 0, size, size);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(image, 8, 8, 8, 8, 0, 0, size, size);
    if (height === 64) {
      ctx.drawImage(image, 40, 8, 8, 8, 0, 0, size, size);
    }
    return true;
  }

  function initFaces() {
    var canvases = document.querySelectorAll('canvas.skin-face[data-face-url]');
    Array.prototype.forEach.call(canvases, function (canvas) {
      var url = canvas.getAttribute('data-face-url');
      if (!url) return;
      var image = new Image();
      image.onload = function () {
        try { drawFace(canvas, image); } catch (err) { /* ignore */ }
      };
      image.src = url;
    });
  }

  function initCopyButtons() {
    var buttons = document.querySelectorAll('[data-copy-target]');
    Array.prototype.forEach.call(buttons, function (button) {
      button.addEventListener('click', function () {
        var target = document.getElementById(button.getAttribute('data-copy-target'));
        if (!target) return;
        var text = (target.textContent || '').trim();
        var original = button.textContent;
        function done(ok) {
          button.textContent = ok ? 'Скопировано' : 'Не удалось';
          window.setTimeout(function () { button.textContent = original; }, 1500);
        }
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
        } else {
          done(false);
        }
      });
    });
  }

  function init() {
    initPreview();
    initFaces();
    initCopyButtons();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
