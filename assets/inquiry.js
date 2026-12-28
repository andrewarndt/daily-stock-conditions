// Shared sender for the site's forms. The site is static, so each submission
// goes two ways at once: FormSubmit emails it to INQUIRY_TO, and a backup copy
// is saved to a private database (BACKUP_API; code in D:\GitHub\forms-backup).
// The visitor gets a thank-you if either one works. Each form carries a hidden
// "_honey" field: people never see it, bots fill it in, and both drop those.
(function () {
  var INQUIRY_TO = "4aholdingscompany@gmail.com";
  var BACKUP_API = "https://forms-backup-api.4aholdingscompany.workers.dev";
  var LIMIT_MS = 10000; // longest a visitor waits on either one

  // keepalive lets a send finish even if the visitor closes the page
  // (browsers only allow it for small requests).
  function post(url, data) {
    var body = JSON.stringify(data);
    return fetch(url, {
      method: "POST",
      keepalive: body.length < 15000,
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: body
    });
  }

  function sendMail(subject, fields, honey) {
    var payload = {};
    Object.keys(fields).forEach(function (k) { payload[k] = fields[k] || "-"; });
    payload._subject = subject;
    payload._template = "table";
    payload._honey = honey || "";
    return post("https://formsubmit.co/ajax/" + INQUIRY_TO, payload).then(checkMail);
  }

  function checkMail(res) {
    return res.json().then(function (j) {
      if (!res.ok || String(j.success) !== "true") throw new Error(j.message || "HTTP " + res.status);
    });
  }

  // Rejects if p takes longer than ms. The request isn't cancelled, so a slow
  // one can still arrive.
  function limit(p, ms) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () { reject(new Error("No answer after " + ms / 1000 + " seconds")); }, ms);
      p.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
    });
  }

  function newKey() {
    var a = new Uint8Array(16);
    crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (n) { return ("0" + n.toString(16)).slice(-2); }).join("");
  }

  // Saves the backup copy; once the email also went through, marks it emailed.
  function saveBackup(mail, subject, fields, honey) {
    var key = newKey();
    var saved = post(BACKUP_API + "/save", { key: key, page: location.pathname, subject: subject, fields: fields, _honey: honey || "" })
      .then(function (res) { if (!res.ok) throw new Error("Backup HTTP " + res.status); });
    saved.then(function () { return mail; })
      .then(function () { return post(BACKUP_API + "/emailed", { key: key }); })
      .catch(function (err) { console.warn("Form: backup copy or email not confirmed", err); });
    return saved;
  }

  // Resolves as soon as either works; rejects only if both fail.
  function either(a, b) {
    return new Promise(function (resolve, reject) {
      var failed = 0;
      function fail(err) { if (++failed === 2) reject(err); }
      a.then(resolve, fail);
      b.then(resolve, fail);
    });
  }

  // fields: plain { label: value } pairs, shown in the email in this order.
  // Resolves once the submission is emailed or saved, rejects with an Error
  // otherwise. emailOnly: skip the backup, for forms that save elsewhere.
  window.sendInquiry = function (subject, fields, honey, emailOnly) {
    var mail = sendMail(subject, fields, honey);
    if (emailOnly) return mail;
    return either(limit(mail, LIMIT_MS), limit(saveBackup(mail, subject, fields, honey), LIMIT_MS));
  };

  window.sendInquiry.email = INQUIRY_TO;
  // For forms that send their own email (engraving, with its image files).
  window.sendInquiry.backup = saveBackup;
  window.sendInquiry.checkMail = checkMail;
  window.sendInquiry.limit = limit;
})();
