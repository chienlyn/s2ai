/* Background-only gestures, shared by chat and its settings iframe. */
(() => {
  'use strict';
  window.BackgroundGestures = {
    mount({background, onClick, onContextMenu}) {
      let press = null;
      const selected = () => !!window.getSelection()?.toString();
      const eligible = event => !event.defaultPrevented && !event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey &&
        event.target instanceof Element && event.target.matches(background) && !selected();
      const insideClient = event => {
        const rect = event.target.getBoundingClientRect();
        return event.clientX >= rect.left + event.target.clientLeft && event.clientX < rect.left + event.target.clientLeft + event.target.clientWidth &&
          event.clientY >= rect.top + event.target.clientTop && event.clientY < rect.top + event.target.clientTop + event.target.clientHeight;
      };
      document.addEventListener('pointerdown', event => {
        press = eligible(event) && insideClient(event) ? {target:event.target, x:event.clientX, y:event.clientY, button:event.button, moved:false} : null;
      }, true);
      document.addEventListener('pointermove', event => {
        if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4) press.moved = true;
      }, true);
      document.addEventListener('pointercancel', () => { press = null; }, true);
      document.addEventListener('dragstart', () => { press = null; }, true);
      window.addEventListener('blur', () => { press = null; });
      function activate(event, callback, button) {
        const start = press;
        press = null;
        if (!callback || !start || start.button !== button || start.target !== event.target || start.moved ||
          Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4 || !eligible(event) || !insideClient(event)) return;
        event.preventDefault();
        callback();
      }
      document.addEventListener('click', event => activate(event, onClick, 0));
      document.addEventListener('contextmenu', event => activate(event, onContextMenu, 2));
    },
  };
})();
