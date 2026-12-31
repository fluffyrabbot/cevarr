/* eslint-disable import/unambiguous -- served directly to the browser as a classic script */
(function webPushSetup() {
  const form = document.querySelector("#web-push-form");
  const toggle = document.querySelector("#web-push-toggle");
  const status = document.querySelector("#web-push-status");
  if (!form || !toggle || !status) {
    return;
  }

  function showStatus(message) {
    status.textContent = message;
    status.hidden = message === "";
  }

  function canUsePush() {
    return (
      globalThis.isSecureContext &&
      "serviceWorker" in navigator &&
      "PushManager" in globalThis &&
      "Notification" in globalThis
    );
  }

  function base64UrlToBytes(value) {
    const padding = "=".repeat((4 - (value.length % 4)) % 4);
    const base64 = (value + padding).replaceAll("-", "+").replaceAll("_", "/");
    const raw = globalThis.atob(base64);
    const bytes = new Uint8Array(raw.length);
    for (let index = 0; index < raw.length; index += 1) {
      bytes[index] = raw.codePointAt(index) || 0;
    }
    return bytes;
  }

  function browserName(ua) {
    if (ua.includes("Firefox/")) return "Firefox";
    if (ua.includes("Edg/")) return "Edge";
    if (ua.includes("Chrome/")) return "Chrome";
    if (ua.includes("Safari/")) return "Safari";
    return "Browser";
  }

  function platformName(ua) {
    if (ua.includes("iPhone")) return "iPhone";
    if (ua.includes("iPad")) return "iPad";
    if (ua.includes("Android")) return "Android";
    if (ua.includes("Mac OS X")) return "macOS";
    if (ua.includes("Windows")) return "Windows";
    if (ua.includes("Linux")) return "Linux";
    return "";
  }

  function deviceLabel() {
    const ua = navigator.userAgent || "";
    const browser = browserName(ua);
    const platform = platformName(ua);
    return platform === "" ? browser : `${browser} on ${platform}`;
  }

  function csrfToken() {
    const input = form.querySelector('input[name="csrf_token"]');
    return input ? input.value : "";
  }

  async function postForm(url, fields, allowNotFound) {
    const token = csrfToken();
    const body = new URLSearchParams({ ...fields, csrf_token: token });
    const response = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "X-CSRF-Token": token,
      },
      body,
    });
    if (allowNotFound && response.status === 404) {
      return;
    }
    let data = { ok: false, error: "Request failed." };
    try {
      data = await response.json();
    } catch {
      /* keep generic fallback message */
    }
    if (!response.ok || !data.ok) {
      throw new Error(data.error || "Could not update browser notifications.");
    }
  }

  const vapidKey = form.dataset.vapidKey || "";
  const swUrl = form.dataset.swUrl || "/sw.js";
  const subscribeUrl = form.getAttribute("action") || "/account/push";
  const unsubscribeUrl = form.dataset.unsubscribeUrl || "/account/push/remove";
  let currentSubscription = null;

  function renderButton() {
    toggle.hidden = false;
    toggle.disabled = false;
    toggle.textContent = currentSubscription ? "Disable in this browser" : "Enable in this browser";
    toggle.className = currentSubscription ? "button" : "button button--primary";
  }

  async function loadState() {
    if (!canUsePush() || vapidKey === "") {
      toggle.hidden = true;
      showStatus(
        "This browser cannot turn on notifications here. Open Cevarr over HTTPS (on an iPhone, add it to the Home Screen first).",
      );
      return;
    }
    try {
      const registration = await navigator.serviceWorker.getRegistration(swUrl);
      currentSubscription = registration ? await registration.pushManager.getSubscription() : null;
      renderButton();
      if (Notification.permission === "denied") {
        showStatus("Notifications are blocked in this browser's site settings.");
      }
    } catch {
      showStatus("Could not check browser notification support.");
    }
  }

  async function enable() {
    if (Notification.permission === "default") {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        showStatus("Notifications were not allowed by this browser.");
        return;
      }
    } else if (Notification.permission !== "granted") {
      showStatus("Notifications are blocked in this browser's site settings.");
      return;
    }
    await navigator.serviceWorker.register(swUrl, { scope: "/" });
    const registration = await navigator.serviceWorker.ready;
    const subscription =
      (await registration.pushManager.getSubscription()) ||
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToBytes(vapidKey),
      }));
    const json = subscription.toJSON();
    await postForm(subscribeUrl, {
      endpoint: json.endpoint || "",
      p256dh: json.keys?.p256dh || "",
      auth: json.keys?.auth || "",
      label: deviceLabel(),
    });
    globalThis.location.reload();
  }

  async function disable() {
    if (!currentSubscription) {
      return;
    }
    const { endpoint } = currentSubscription;
    await postForm(unsubscribeUrl, { endpoint }, true);
    await currentSubscription.unsubscribe();
    globalThis.location.reload();
  }

  async function handleToggle() {
    toggle.disabled = true;
    showStatus(currentSubscription ? "Turning off…" : "Turning on…");
    try {
      await (currentSubscription ? disable() : enable());
    } catch (error) {
      toggle.disabled = false;
      showStatus(error instanceof Error ? error.message : "Could not update browser notifications.");
    }
  }

  toggle.addEventListener("click", () => {
    handleToggle();
  });

  loadState();
})();
