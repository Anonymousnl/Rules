// ==UserScript==
// @name			爱奇艺去暂停广告
// @namespace		https://github.com/Anonymousnl/Rules/tree/master/Greasy
// @version			2027010203
// @description		阻止暂停时视频被缩小
// @author			Anonymousnl
// @license			MIT
// @icon			https://github.com/Anonymousnl/Rules/raw/refs/heads/master/Greasy/Icons/iqiyi.png
// @match			*://*.iqiyi.com/*
// @grant			none
// @downloadURL		https://github.com/Anonymousnl/Rules/raw/master/Greasy/%E7%88%B1%E5%A5%87%E8%89%BA%E5%8E%BB%E6%9A%82%E5%81%9C%E5%B9%BF%E5%91%8A.user.js
// @updateURL		https://github.com/Anonymousnl/Rules/raw/master/Greasy/%E7%88%B1%E5%A5%87%E8%89%BA%E5%8E%BB%E6%9A%82%E5%81%9C%E5%B9%BF%E5%91%8A.user.js
// ==/UserScript==
(function() {
    var BTN = '.pause-max-close-btn';
    var VL = '.iqp-player-videolayer';
    /* 轮询间隔：暂停广告出现后 150ms 内即可点到，肉眼不可感知；
     * 之前 30ms 常驻轮询 + 全文档 MutationObserver 不限频回调，在弹幕/进度条频繁改 DOM 时开销过大。 */
    var TICK_MS = 150;
    /* 观察器触发的检查最小间隔，避免 DOM 抖动时无限触发 */
    var OBSERVER_MIN_GAP_MS = 80;
    var CSS = [
        '.maxPauseAd-container{display:none!important}',
        /* ★ 真凶：视频层上的 inline transform（scale + translate），这里压死 */
        '.iqp-player-videolayer{transform:none!important;' +
        'width:100%!important;height:100%!important;top:0!important;left:0!important;' +
        'border-radius:0!important;transition:none!important;animation:none!important}'
    ].join('\n');
    (function injectCSS() {
        var host = document.head || document.documentElement;
        if (!host) return setTimeout(injectCSS, 20);
        var s = document.createElement('style');
        s.textContent = CSS;
        host.appendChild(s);
    })();
    /* JS 双保险：万一爱奇艺用 inline !important 写 transform，CSS 会被顶掉，
    就用 JS 反复写 inline !important（后写入者胜） */
    function forceTransform() {
        var vl = document.querySelector(VL);
        if (!vl) return;
        if (vl.style.transform && vl.style.transform !== 'none') {
            vl.style.setProperty('transform', 'none', 'important');
        }
        if (vl.style.getPropertyValue('scale')) vl.style.setProperty('scale', 'none', 'important');
        if (vl.style.getPropertyValue('translate')) vl.style.setProperty('translate', 'none', 'important');
    }

    function guardVL() {
        var vl = document.querySelector(VL);
        if (!vl || vl.__guard) return;
        vl.__guard = true;
        /* style 一变（爱奇艺写入 transform）就在渲染前改回来 */
        new MutationObserver(forceTransform)
            .observe(vl, {
                attributes: true,
                attributeFilter: ['style']
            });
    }

    /* 每个关闭按钮只点一次：避免同一节点被 150ms 轮询反复点击，
     * 同时不再依赖 offsetParent 判断可见性（position:fixed 元素的 offsetParent
     * 恒为 null，旧写法会把真正可点的按钮也跳过）。 */
    var clicked = typeof WeakSet === 'function' ? new WeakSet() : null;

    function autoClick() {
        var btns = document.querySelectorAll(BTN);
        for (var i = 0; i < btns.length; i++) {
            var b = btns[i];
            if (clicked) {
                if (clicked.has(b)) continue;
                clicked.add(b);
            }
            b.click();
        }
    }

    /* 单次巡检：三件事都是一次 querySelector，成本极低 */
    function tick() {
        if (document.hidden) return; // 后台标签页无需处理
        guardVL();
        forceTransform();
        autoClick();
    }

    /* 全文档 childList 变化（弹幕、进度条、列表）非常频繁，
     * 这里把观察器回调合并限频，而不是每次 DOM 变化都巡检。 */
    var observerTimer = null;
    var lastObserverTick = 0;

    function scheduleTick() {
        if (observerTimer) return;
        var wait = Math.max(0, OBSERVER_MIN_GAP_MS - (Date.now() - lastObserverTick));
        observerTimer = setTimeout(function() {
            observerTimer = null;
            lastObserverTick = Date.now();
            tick();
        }, wait);
    }

    setInterval(tick, TICK_MS);
    document.addEventListener('pause', function() {
        forceTransform();
        autoClick();
    }, true);
    new MutationObserver(scheduleTick)
        .observe(document.documentElement, {
            childList: true,
            subtree: true
        });
})();
