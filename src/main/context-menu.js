'use strict';

/**
 * Native context menus: the page menu for tabs (spec 2.2.8), the edit menu for
 * text fields in the browser UI, and the templates behind nimbus.menu.popup
 * (spec 8.2).
 */

const { Menu, clipboard } = require('electron');
const urls = require('./urls');

function create(ctx) {
  function ellipsise(text, max) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    return clean.length > max ? clean.slice(0, max - 1).trimEnd() + '…' : clean;
  }

  /** Collapse runs of separators and trim them from both ends. */
  function tidy(template) {
    const out = [];
    for (const item of template) {
      if (item.type === 'separator' && (out.length === 0 || out[out.length - 1].type === 'separator')) continue;
      out.push(item);
    }
    while (out.length && out[out.length - 1].type === 'separator') out.pop();
    return out;
  }

  function popup(template, record, position) {
    const items = tidy(template);
    if (!items.length || !record || record.win.isDestroyed()) return;
    const options = { window: record.win };
    if (position) {
      options.x = position.x;
      options.y = position.y;
    }
    Menu.buildFromTemplate(items).popup(options);
  }

  function editItems(webContents, params) {
    const flags = params.editFlags || {};
    const items = [];
    const suggestions = Array.isArray(params.dictionarySuggestions) ? params.dictionarySuggestions.slice(0, 5) : [];
    if (params.misspelledWord) {
      for (const suggestion of suggestions) {
        items.push({ label: suggestion, click: () => webContents.replaceMisspelling(suggestion) });
      }
      if (!suggestions.length) items.push({ label: 'No spelling suggestions', enabled: false });
      items.push({
        label: 'Add to dictionary',
        click: () => webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord)
      });
      items.push({ type: 'separator' });
    }
    items.push(
      { label: 'Undo', enabled: !!flags.canUndo, click: () => webContents.undo() },
      { label: 'Redo', enabled: !!flags.canRedo, click: () => webContents.redo() },
      { type: 'separator' },
      { label: 'Cut', enabled: !!flags.canCut, click: () => webContents.cut() },
      { label: 'Copy', enabled: !!flags.canCopy, click: () => webContents.copy() },
      { label: 'Paste', enabled: !!flags.canPaste, click: () => webContents.paste() },
      { label: 'Select all', enabled: flags.canSelectAll !== false, click: () => webContents.selectAll() }
    );
    return items;
  }

  /** Context menu inside a tab. */
  function showForGuest(webContents, params) {
    const record = ctx.windows.forGuest(webContents);
    if (!record) return;
    const pageUrl = webContents.getURL();
    // Extension pages get the same reduced menu as Nimbus's own pages.
    const internal = urls.isInternalUrl(pageUrl) || urls.isExtensionUrl(pageUrl);
    const fromWeb = /^https?:/i.test(pageUrl);
    const canOpen = (url) => (fromWeb ? urls.isWebOpenableUrl(url) : urls.isAllowedTabUrl(url));
    const template = [];
    const selection = typeof params.selectionText === 'string' ? params.selectionText.trim() : '';
    const history = webContents.navigationHistory;

    if (!internal) {
      // 1. Link
      if (params.linkURL) {
        const link = params.linkURL;
        if (canOpen(link)) {
          template.push(
            { label: 'Open link in new tab', click: () => ctx.windows.openTab(record, link, true) },
            {
              label: 'Open link in new window',
              click: () => ctx.windows.createWindow({ profileId: record.profileId, urls: [link], isPrivate: record.isPrivate })
            },
            {
              label: 'Open link in private window',
              click: () => ctx.windows.createWindow({ profileId: record.profileId, urls: [link], isPrivate: true })
            }
          );
        }
        template.push({ label: 'Copy link address', click: () => clipboard.writeText(link) });
        template.push({ type: 'separator' });
      }

      // 2. Image
      if (params.mediaType === 'image' && params.srcURL) {
        const src = params.srcURL;
        if (canOpen(src) || /^data:image\//i.test(src)) {
          template.push({ label: 'Open image in new tab', click: () => ctx.windows.openTab(record, src, true) });
        }
        template.push(
          { label: 'Save image as…', click: () => ctx.downloads.saveAs(webContents, src) },
          { label: 'Copy image', enabled: params.hasImageContents !== false, click: () => webContents.copyImageAt(params.x, params.y) },
          { label: 'Copy image address', click: () => clipboard.writeText(src) },
          { type: 'separator' }
        );
      }
    }

    // 3. Selection (outside editable fields; fields get the full edit group)
    if (selection && !params.isEditable) {
      template.push({ label: 'Copy', click: () => webContents.copy() });
      const runtime = ctx.profiles.of(record);
      if (!internal && runtime) {
        const engine = runtime.store.settings.currentEngine();
        template.push({
          label: 'Search ' + engine.name + ' for “' + ellipsise(selection, 30) + '”',
          click: () => {
            const target = engine.searchUrl.replace(/%s/g, encodeURIComponent(selection.slice(0, 2000)));
            ctx.windows.openTab(record, target, false);
          }
        });
      }
      template.push({ type: 'separator' });
    }

    // 4. Editable field
    if (params.isEditable) {
      template.push(...editItems(webContents, params), { type: 'separator' });
    }

    // 5. Page
    const nothingSpecific = !params.linkURL && params.mediaType !== 'image' && !selection && !params.isEditable;
    if (nothingSpecific || internal || params.isEditable || selection) {
      const command = (name) => () => {
        ctx.windows.focus(record);
        ctx.windows.send(record, 'nimbus:ui:command', { name });
      };
      template.push(
        { label: 'Back', enabled: history.canGoBack(), click: command('back') },
        { label: 'Forward', enabled: history.canGoForward(), click: command('forward') },
        { label: 'Reload', click: command('reload') }
      );
      if (!internal) {
        template.push(
          { label: 'Print…', click: command('print') },
          { label: 'View page source', enabled: /^(https?|file):/i.test(pageUrl), click: command('view-source') }
        );
      }
      template.push({ type: 'separator' });
    }

    // 6. Always last
    template.push({ label: 'Inspect', click: () => webContents.inspectElement(params.x, params.y) });

    popup(template, record);
  }

  /** Context menu in the browser UI itself: only text fields get one. */
  function showForChrome(record, params) {
    if (!params.isEditable || record.win.isDestroyed()) return;
    popup(editItems(record.win.webContents, params), record);
  }

  /* -------------------------------------------------------------------- *
   * nimbus.menu.popup templates
   * -------------------------------------------------------------------- */

  function tabTemplate(context, pick) {
    const c = context || {};
    return [
      { label: 'New tab to the right', click: pick('new-tab-right') },
      { label: 'Move tab to new window', enabled: Number(c.tabCount) > 1, click: pick('move-to-window') },
      { type: 'separator' },
      { label: 'Reload', click: pick('reload') },
      { label: 'Duplicate', click: pick('duplicate') },
      { label: c.pinned ? 'Unpin tab' : 'Pin tab', click: pick('pin') },
      { label: c.muted ? 'Unmute tab' : 'Mute tab', click: pick('mute') },
      { type: 'separator' },
      { label: 'Close tab', click: pick('close') },
      { label: 'Close other tabs', enabled: Number(c.tabCount) > 1, click: pick('close-others') },
      { label: 'Close tabs to the right', enabled: !!c.hasTabsToRight, click: pick('close-right') },
      { type: 'separator' },
      { label: 'Reopen closed tab', enabled: !!c.canReopen, click: pick('reopen') }
    ];
  }

  function bookmarkTemplate(context, pick, record) {
    const c = context || {};
    const id = typeof c.id === 'string' ? c.id : '';
    const runtime = ctx.profiles.of(record);
    const bookmarks = runtime ? runtime.store.bookmarks : null;
    const node = bookmarks ? bookmarks.get(id) : null;
    const isFolder = node ? node.type === 'folder' : c.type === 'folder';
    const url = node && node.url ? node.url : (typeof c.url === 'string' ? c.url : '');
    const isRoot = id === 'bar' || id === 'other';
    const template = [];
    if (isFolder) {
      template.push({
        label: 'Open all bookmarks',
        enabled: !!bookmarks && bookmarks.bookmarkChildCount(id) > 0,
        click: pick('open-all')
      });
    } else {
      const openable = urls.isAllowedTabUrl(url);
      template.push(
        { label: 'Open in new tab', enabled: openable, click: pick('open-new-tab') },
        {
          label: 'Open in new window',
          enabled: openable,
          click: pick('open-new-window', () => ctx.windows.createWindow({ profileId: record.profileId, urls: [url], isPrivate: record.isPrivate }))
        },
        {
          label: 'Open in private window',
          enabled: openable,
          click: pick('open-private', () => ctx.windows.createWindow({ profileId: record.profileId, urls: [url], isPrivate: true }))
        }
      );
    }
    template.push({ type: 'separator' });
    template.push({ label: isFolder ? 'Rename…' : 'Edit…', enabled: !isRoot, click: pick('edit') });
    if (!isFolder) {
      template.push({ label: 'Copy link address', click: pick('copy-link', () => clipboard.writeText(url)) });
    }
    template.push({ label: 'Delete', enabled: !isRoot, click: pick('delete') });
    template.push({ type: 'separator' });
    template.push({ label: 'Add folder…', click: pick('add-folder') });
    template.push({ label: 'Manage bookmarks', click: pick('manage') });
    return template;
  }

  function bookmarksBarTemplate(context, pick) {
    const c = context || {};
    return [
      { label: 'Add this page…', enabled: !!c.canAddPage, click: pick('add-page') },
      { label: 'Add folder…', click: pick('add-folder') },
      { type: 'separator' },
      { label: 'Hide bookmarks bar', click: pick('hide-bar') },
      { label: 'Manage bookmarks', click: pick('manage') }
    ];
  }

  /**
   * Pop up a native template for the browser UI and resolve with the chosen
   * action id, or null when the menu is dismissed.
   */
  function popupTemplate(record, templateId, context, position) {
    return new Promise((resolve) => {
      if (!record || record.win.isDestroyed()) {
        resolve(null);
        return;
      }
      let settled = false;
      const settle = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      // `work` runs in main before the promise resolves (rows marked "(main)").
      const pick = (actionId, work) => () => {
        if (work) {
          try {
            work();
          } catch (err) {
            // The UI still learns which row was chosen.
          }
        }
        settle(actionId);
      };

      let template;
      if (templateId === 'tab') template = tabTemplate(context, pick);
      else if (templateId === 'bookmark') template = bookmarkTemplate(context, pick, record);
      else if (templateId === 'bookmarks-bar') template = bookmarksBarTemplate(context, pick);
      else {
        resolve(null);
        return;
      }

      const options = {
        window: record.win,
        // The click handler runs after the menu closes on some platforms.
        callback: () => setTimeout(() => settle(null), 150)
      };
      if (position && Number.isFinite(position.x) && Number.isFinite(position.y)) {
        options.x = Math.max(0, Math.round(position.x));
        options.y = Math.max(0, Math.round(position.y));
      }
      try {
        Menu.buildFromTemplate(tidy(template)).popup(options);
      } catch (err) {
        settle(null);
      }
    });
  }

  return { showForGuest, showForChrome, popupTemplate };
}

module.exports = { create };
