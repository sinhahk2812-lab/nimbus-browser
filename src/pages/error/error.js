/* Nimbus error page (nimbus://error/?url=&code=&desc=) — DESIGN_SPEC 9.8, 10.8 */
(function () {
  'use strict';

  var kit = window.PageKit;
  var $ = function (id) { return document.getElementById(id); };

  var MAX_SHOWN = 300;

  /* Everything in the query string is untrusted: it only ever reaches textContent. */
  var params;
  try {
    params = new URLSearchParams(window.location.search);
  } catch (err) {
    params = new URLSearchParams('');
  }
  var rawUrl = String(params.get('url') || '');
  var rawCode = String(params.get('code') || '').trim();
  var code = /^-?\d{1,6}$/.test(rawCode) ? parseInt(rawCode, 10) : null;
  var desc = String(params.get('desc') || '').slice(0, MAX_SHOWN);

  function classify(value) {
    if (value === -106) {
      return { icon: 'offline', title: 'You\'re offline', message: 'Check your internet connection. Nimbus will try again when you\'re back online.' };
    }
    if (value === -105 || value === -137) {
      return { icon: 'search', title: 'Can\'t find this site', message: 'Check the address for typing mistakes.' };
    }
    if (value === -102 || value === -101 || value === -100 || value === -104 || value === -109) {
      return { icon: 'alert', title: 'Can\'t connect to this site', message: 'The site might be down, or it refused the connection.' };
    }
    if (value === -118 || value === -7) {
      return { icon: 'clock', title: 'This site took too long to respond', message: 'It might be busy. Try again in a moment.' };
    }
    if (value !== null && value <= -200 && value >= -299) {
      return { icon: 'warning', title: 'This connection isn\'t private', message: 'Nimbus couldn\'t confirm that this site is who it says it is, so it didn\'t open it.' };
    }
    if (value === -310) {
      return { icon: 'alert', title: 'This page isn\'t redirecting properly', message: 'The site keeps sending the browser in circles. Clearing its cookies can help.' };
    }
    if (value === -6) {
      return { icon: 'file', title: 'File not found', message: 'It may have been moved, renamed or deleted.' };
    }
    if (value === -300 || value === -301 || value === -302) {
      return { icon: 'alert', title: 'This address isn\'t valid', message: 'Check the address and try again.' };
    }
    if (value === -1000) {
      return { icon: 'alert', title: 'This page stopped working', message: 'Something went wrong while showing this page.' };
    }
    return { icon: 'alert', title: 'This page can\'t be opened', message: 'Something went wrong while loading it.' };
  }

  /* The failed URL may be retried only when it parses and is http, https or file. */
  var parsed = rawUrl ? kit.parseUrl(rawUrl) : null;
  var retryUrl = parsed && /^(https?:|file:)$/.test(parsed.protocol) ? parsed.href : '';

  function shownHost() {
    if (parsed && parsed.host) return parsed.host;
    if (parsed && parsed.protocol === 'file:') {
      try {
        return decodeURIComponent(parsed.pathname);
      } catch (err) {
        return parsed.pathname;
      }
    }
    return rawUrl;
  }

  var kind = classify(code);
  var host = shownHost();
  var shown = host.length > MAX_SHOWN ? host.slice(0, MAX_SHOWN) + '…' : host;

  document.title = (parsed && parsed.host) || (parsed && parsed.protocol === 'file:' && shown) || 'Problem loading page';

  kit.setIcon($('err-icon'), kind.icon, 40);
  $('err-title').textContent = kind.title;
  $('err-message').textContent = kind.message;

  var hostNode = $('err-host');
  if (shown) {
    hostNode.textContent = shown;
    hostNode.title = rawUrl.slice(0, 2000);
    hostNode.hidden = false;
  }

  var detail = 'Error';
  if (code !== null) detail += ' ' + code;
  if (desc) detail += ': ' + desc;
  if (code === null && !desc) $('err-details').hidden = true;
  else $('err-detail').textContent = detail;

  var retryButton = $('err-retry');
  var retried = false;

  function retry() {
    if (!retryUrl || retried) return;
    retried = true;
    retryButton.disabled = true;
    kit.openUrl(retryUrl).then(function () {
      // Still here after a moment (the load failed again or was blocked): allow another go.
      setTimeout(function () {
        retried = false;
        retryButton.disabled = false;
      }, 1500);
    });
  }

  if (retryUrl) {
    $('err-retry-label').textContent = code === -1000 ? 'Reload' : 'Try again';
    retryButton.hidden = false;
    retryButton.addEventListener('click', retry);
    if (code === -106) window.addEventListener('online', retry, { once: true });
  }
})();
