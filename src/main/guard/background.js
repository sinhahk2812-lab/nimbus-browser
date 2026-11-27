'use strict';

/**
 * Nimbus request guard — the background page of an extension Nimbus loads
 * into every profile itself (src/main/guard.js explains why).
 *
 * It does what the main process otherwise does with Electron's webRequest:
 *   - drops the Cookie and Set-Cookie headers of third-party requests,
 *   - adds the DNT and Sec-GPC headers.
 * The main process tells it which of the two the profile has switched on
 * (nimbusGuard.configure) and which page each tab shows (nimbusGuard.top).
 * Until it has been told, both are on.
 */
(function () {
  var urls = module.exports;
  var config = { doNotTrack: true, blockThirdPartyCookies: true };
  /** Tab id (the id of the tab's webContents) -> address or origin of the page the tab shows. */
  var tops = Object.create(null);

  function isWeb(url) {
    return /^(https?|wss?):/i.test(url);
  }

  /**
   * The page a request belongs to. Requests of the page itself carry its
   * origin as their initiator; for everything else of the tab (frames inside
   * it) the tab's last known page is used. Requests without a tab (service
   * workers) only have their initiator.
   */
  function topOf(details) {
    if (details.tabId >= 0) {
      if (details.frameId === 0 && details.type !== 'main_frame' && details.initiator) tops[details.tabId] = details.initiator;
      if (typeof tops[details.tabId] === 'string') return tops[details.tabId];
    }
    return details.initiator || '';
  }

  function isThirdParty(details) {
    if (details.type === 'main_frame') return false;
    return urls.isThirdParty(details.url, topOf(details));
  }

  function without(headers, name) {
    return headers.filter(function (header) {
      return String(header.name).toLowerCase() !== name;
    });
  }

  // The page a tab shows changes when the response of a main-frame navigation arrives.
  chrome.webRequest.onResponseStarted.addListener(function (details) {
    if (details.tabId >= 0 && details.frameId === 0) tops[details.tabId] = details.url;
  }, { urls: ['<all_urls>'], types: ['main_frame'] });

  chrome.webRequest.onBeforeSendHeaders.addListener(function (details) {
    if (!isWeb(details.url) || !details.requestHeaders) return {};
    var thirdParty = isThirdParty(details);
    if (!config.doNotTrack && !(config.blockThirdPartyCookies && thirdParty)) return {};
    var headers = details.requestHeaders;
    if (config.doNotTrack) {
      headers = without(without(headers, 'dnt'), 'sec-gpc');
      headers.push({ name: 'DNT', value: '1' });
      headers.push({ name: 'Sec-GPC', value: '1' });
    }
    if (config.blockThirdPartyCookies && thirdParty) headers = without(headers, 'cookie');
    return { requestHeaders: headers };
  }, { urls: ['<all_urls>'] }, ['blocking', 'requestHeaders', 'extraHeaders']);

  chrome.webRequest.onHeadersReceived.addListener(function (details) {
    if (!config.blockThirdPartyCookies || !details.responseHeaders || !isThirdParty(details)) return {};
    var headers = without(details.responseHeaders, 'set-cookie');
    return headers.length === details.responseHeaders.length ? {} : { responseHeaders: headers };
  }, { urls: ['<all_urls>'] }, ['blocking', 'responseHeaders', 'extraHeaders']);

  window.nimbusGuard = {
    configure: function (next) {
      config = { doNotTrack: !!(next && next.doNotTrack), blockThirdPartyCookies: !!(next && next.blockThirdPartyCookies) };
      return 'ok';
    },
    top: function (tabId, url) {
      if (typeof url === 'string') tops[tabId] = url;
      else delete tops[tabId];
      return 'ok';
    }
  };
})();
