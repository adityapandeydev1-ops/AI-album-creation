(() => {
  "use strict";

  const MODEL_URL = "https://justadudewhohacks.github.io/face-api.js/models";
  const views = ["overview", "album", "schedule", "find"];
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const state = {
    event: null,
    photos: [],
    ownerKey: null,
    isOwner: false,
    selfie: null,
    selfieUrl: null,
    view: "overview",
    uploadBusy: false,
    scanBusy: false,
  };
  let faceApiPromise;

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  }

  async function api(path, options = {}) {
    const { ownerKey = state.ownerKey, ...requestOptions } = options;
    const headers = new Headers(requestOptions.headers || {});
    let body = requestOptions.body;
    if (body && !(body instanceof FormData)) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(body);
    }
    if (ownerKey) headers.set("Authorization", `Bearer ${ownerKey}`);
    const response = await fetch(path, { ...requestOptions, headers, body });
    let payload = {};
    try {
      payload = await response.json();
    } catch (error) {
      if (response.ok) throw new Error("The server returned an unreadable response.");
    }
    if (!response.ok) {
      const error = new Error(payload.error || `Request failed (${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  function showToast(message) {
    const toast = $("#toast");
    toast.textContent = message;
    toast.classList.add("show");
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => toast.classList.remove("show"), 3500);
  }

  function ownerStorageKey(eventId) {
    return `gather.owner.${eventId}`;
  }

  function eventApiPath(suffix = "") {
    return `/api/events/${encodeURIComponent(state.event.id)}${suffix}`;
  }

  function eventShareUrl() {
    if (!state.event) return "";
    return `${window.location.origin}${window.location.pathname}?event=${encodeURIComponent(state.event.id)}`;
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`${label} copied.`);
    } catch {
      window.prompt(`Copy ${label.toLowerCase()}:`, text);
    }
  }

  function populateShareDialog() {
    $("#guest-share-url").value = eventShareUrl();
    $("#owner-key-display").value = state.ownerKey || "";
    $("#share-dialog").showModal();
  }

  function openEventDialog() {
    $("#event-form").reset();
    $("#event-dialog").showModal();
  }

  function openCeremonyDialog() {
    if (!state.event || !state.isOwner) {
      showToast("Only the event owner can change the schedule.");
      return;
    }
    const date = state.event.date || new Date().toISOString().slice(0, 10);
    $("#ceremony-form").reset();
    $("#ceremony-start").value = `${date}T10:00`;
    $("#ceremony-end").value = `${date}T12:00`;
    $("#ceremony-dialog").showModal();
  }

  function navigate(view) {
    if (!views.includes(view)) return;
    if (view !== "overview" && !state.event) {
      showToast("Open a guest link or create an event album first.");
      return;
    }
    state.view = view;
    for (const name of views) $(`#view-${name}`).classList.toggle("is-visible", name === view);
    $$(".nav-link").forEach(button => button.classList.toggle("is-active", button.dataset.view === view));
    $("#breadcrumb-current").textContent = { overview: "Overview", album: "Event album", schedule: "Ceremony schedule", find: "Find my photos" }[view];
    render();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function formatDate(value, options = { year: "numeric", month: "short", day: "numeric" }) {
    if (!value) return "Date not set";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "Date not set" : new Intl.DateTimeFormat(undefined, options).format(date);
  }

  function formatRange(start, end) {
    const startDate = new Date(start);
    const endDate = new Date(end);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) return "Time not set";
    const date = formatDate(startDate);
    const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
    return `${date} · ${time.format(startDate)} – ${time.format(endDate)}`;
  }

  function datetimeLocalValue(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 16);
  }

  function eventSummary() {
    if (!state.event) return "";
    return [formatDate(state.event.date), state.event.place].filter(Boolean).join(" · ");
  }

  function ceremonyFor(photo) {
    const time = new Date(photo.capturedAt).getTime();
    return state.event.ceremonies.find(item => {
      const start = new Date(item.start).getTime();
      const end = new Date(item.end).getTime();
      return Number.isFinite(time) && time >= start && time <= end;
    }) || null;
  }

  function readExifCaptureTime(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.byteLength < 4 || view.getUint16(0, false) !== 0xffd8) return null;
    let offset = 2;
    while (offset + 4 <= view.byteLength) {
      if (view.getUint8(offset) !== 0xff) return null;
      const marker = view.getUint8(offset + 1);
      if (marker === 0xda || marker === 0xd9) return null;
      const segmentLength = view.getUint16(offset + 2, false);
      const segmentEnd = offset + 2 + segmentLength;
      if (segmentLength < 2 || segmentEnd > view.byteLength) return null;
      const payload = offset + 4;
      const hasExifHeader = marker === 0xe1 && payload + 14 <= segmentEnd
        && bytes[payload] === 0x45 && bytes[payload + 1] === 0x78
        && bytes[payload + 2] === 0x69 && bytes[payload + 3] === 0x66
        && bytes[payload + 4] === 0 && bytes[payload + 5] === 0;
      if (hasExifHeader) {
        const tiff = payload + 6;
        const littleEndian = view.getUint16(tiff, false) === 0x4949;
        const read16 = position => view.getUint16(position, littleEndian);
        const read32 = position => view.getUint32(position, littleEndian);
        if (read16(tiff + 2) !== 42) return null;
        const ifd0 = tiff + read32(tiff + 4);
        const findTag = (ifd, tag) => {
          if (ifd + 2 > segmentEnd) return null;
          const count = read16(ifd);
          for (let index = 0; index < count; index++) {
            const entry = ifd + 2 + index * 12;
            if (entry + 12 > segmentEnd) return null;
            if (read16(entry) === tag) return entry;
          }
          return null;
        };
        const tagValue = entry => {
          if (!entry) return null;
          const type = read16(entry + 2);
          const count = read32(entry + 4);
          if (type === 4 && count === 1) return read32(entry + 8);
          if (type !== 2 || count < 1 || count > 64) return null;
          const valueOffset = count <= 4 ? entry + 8 : tiff + read32(entry + 8);
          if (valueOffset + count > segmentEnd) return null;
          return String.fromCharCode(...bytes.subarray(valueOffset, valueOffset + count)).replace(/\0.*$/, "");
        };
        const exifIfdTag = findTag(ifd0, 0x8769);
        const exifIfdOffset = exifIfdTag ? tagValue(exifIfdTag) : null;
        const exifIfd = Number.isInteger(exifIfdOffset) ? tiff + exifIfdOffset : null;
        const originalDate = exifIfd ? tagValue(findTag(exifIfd, 0x9003)) : null;
        const digitizedDate = exifIfd ? tagValue(findTag(exifIfd, 0x9004)) : null;
        const imageDate = tagValue(findTag(ifd0, 0x0132));
        const value = originalDate || digitizedDate || imageDate;
        const match = typeof value === "string" && value.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
        if (!match) return null;
        const [, year, month, day, hour, minute, second] = match.map(Number);
        const date = new Date(year, month - 1, day, hour, minute, second);
        if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day
          || date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second) return null;
        return date;
      }
      offset = segmentEnd;
    }
    return null;
  }

  async function captureTimeFor(file) {
    const fallback = new Date(file.lastModified || Date.now());
    if (file.type !== "image/jpeg" && file.type !== "image/jpg") return fallback.toISOString();
    try {
      const bytes = new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer());
      return (readExifCaptureTime(bytes) || fallback).toISOString();
    } catch (error) {
      console.warn(`Could not read capture metadata for "${file.name}"; using its file timestamp.`, error);
      return fallback.toISOString();
    }
  }

  function renderOverview() {
    const host = $("#overview-albums");
    if (!state.event) {
      host.innerHTML = `<div class="empty-state"><div class="empty-icon">✳</div><h3>Your first album is waiting</h3><p>Create a shared album, add the photos and schedule, then send guests a link to find their moments.</p><button class="button button-dark" data-action="create-event">Create your first album</button></div>`;
      return;
    }
    const summary = eventSummary();
    host.innerHTML = `<article class="album-card"><div class="album-cover color-1"><span class="cover-pill">${escapeHtml(state.event.ceremonies.length ? `${state.event.ceremonies.length} moments` : "New collection")}</span></div><div class="album-card-body"><h3>${escapeHtml(state.event.name)}</h3><div class="album-meta"><span>${escapeHtml(summary || "Event date not set")}</span><span>${state.event.photos.length} photos</span></div><button class="album-open" data-view-link="album">Open album <span>→</span></button></div></article>`;
  }

  function photoCard(photo, matched = false) {
    const ceremony = ceremonyFor(photo);
    const url = photo.url;
    let controls = "";
    if (matched) {
      controls = `<a class="photo-download" href="${escapeHtml(url)}" download="${escapeHtml(photo.name)}">↓ Download photo</a>`;
    } else if (state.isOwner) {
      controls = `<div class="photo-time-row"><input class="photo-time-input" data-photo-time="${escapeHtml(photo.id)}" type="datetime-local" aria-label="Capture time for ${escapeHtml(photo.name)}" value="${datetimeLocalValue(photo.capturedAt)}"><button class="photo-delete" data-action="delete-photo" data-id="${escapeHtml(photo.id)}" aria-label="Remove ${escapeHtml(photo.name)}">×</button></div>`;
    } else {
      controls = `<span class="photo-time-label">${escapeHtml(formatDate(photo.capturedAt, { hour: "numeric", minute: "2-digit" }))}</span>`;
    }
    return `<article class="photo-card" data-photo-id="${escapeHtml(photo.id)}"><div class="photo-image-wrap"><img class="photo-image" src="${escapeHtml(url)}" alt="${escapeHtml(photo.name)}" loading="lazy"><span class="photo-ceremony-tag">${escapeHtml(ceremony?.name || (state.event.ceremonies.length ? "Unsorted" : "Add a schedule"))}</span></div><div class="photo-card-body"><span class="photo-name" title="${escapeHtml(photo.name)}">${escapeHtml(photo.name)}</span>${controls}</div></article>`;
  }

  function renderAlbum() {
    if (!state.event) return;
    const event = state.event;
    $("#album-title").textContent = event.name;
    $("#album-subtitle").textContent = eventSummary() || "A home for every moment.";
    $("#photo-count").textContent = event.photos.length;
    $("#ceremony-count").textContent = event.ceremonies.length;
    $("#moment-total").textContent = `${event.photos.length} ${event.photos.length === 1 ? "photo" : "photos"}`;
    $("#event-access").hidden = false;
    $("#event-role-label").textContent = state.isOwner ? "Owner tools enabled" : "Guest view · read only";
    $("#event-role-label").classList.toggle("guest", !state.isOwner);
    $("#claim-owner-button").hidden = state.isOwner;
    $$('[data-action="show-owner-key"]').forEach(button => { button.hidden = !state.isOwner; });
    $$('[data-action="delete-event"]').forEach(button => { button.hidden = !state.isOwner; });
    $("#upload-photos-button").hidden = !state.isOwner;
    const filter = $("#ceremony-filter");
    const selected = filter.value;
    filter.innerHTML = `<option value="all">All moments</option><option value="unsorted">Unsorted</option>${event.ceremonies.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)}</option>`).join("")}`;
    if ([...filter.options].some(option => option.value === selected)) filter.value = selected;
    const ceremonyOrder = new Map([...event.ceremonies]
      .sort((a, b) => new Date(a.start) - new Date(b.start))
      .map((item, index) => [item.id, index]));
    const visible = state.photos.filter(photo => {
      if (filter.value === "all") return true;
      if (filter.value === "unsorted") return !ceremonyFor(photo);
      return ceremonyFor(photo)?.id === filter.value;
    }).sort((a, b) => {
      const aOrder = ceremonyOrder.get(ceremonyFor(a)?.id) ?? Number.MAX_SAFE_INTEGER;
      const bOrder = ceremonyOrder.get(ceremonyFor(b)?.id) ?? Number.MAX_SAFE_INTEGER;
      return aOrder - bOrder || new Date(a.capturedAt) - new Date(b.capturedAt);
    });
    $("#photo-empty").hidden = event.photos.length !== 0;
    $("#photo-empty h3").textContent = state.isOwner ? "Your album starts here" : "The owner is setting up this album";
    $("#photo-empty p").textContent = state.isOwner
      ? "Add event photos and a schedule to start sorting the day into moments."
      : "The event owner will add the photos and schedule. Check back soon.";
    $("#photo-empty button").hidden = !state.isOwner;
    $("#photo-grid").innerHTML = visible.map(photo => photoCard(photo)).join("");
    $("#photo-grid").hidden = visible.length === 0;
  }

  function renderSchedule() {
    if (!state.event) return;
    $("#schedule-event-note").textContent = [state.event.name, eventSummary()].filter(Boolean).join(" · ");
    $("#add-ceremony-button").hidden = !state.isOwner;
    const list = [...state.event.ceremonies].sort((a, b) => new Date(a.start) - new Date(b.start));
    $("#schedule-empty").hidden = list.length !== 0;
    $("#schedule-empty h3").textContent = state.isOwner ? "Give the day a little structure" : "The schedule is coming together";
    $("#schedule-empty p").textContent = state.isOwner
      ? "Add time windows for each ceremony. Photos with matching capture times will be sorted for you."
      : "The event owner has not added ceremony times yet.";
    $("#schedule-empty button").hidden = !state.isOwner;
    $("#ceremony-list").innerHTML = list.map((item, index) => {
      const count = state.photos.filter(photo => ceremonyFor(photo)?.id === item.id).length;
      return `<article class="ceremony-item"><div class="ceremony-left"><span class="ceremony-mark">${String(index + 1).padStart(2, "0")}</span><div><h3>${escapeHtml(item.name)}</h3><div class="ceremony-time">${escapeHtml(formatRange(item.start, item.end))}</div><div class="ceremony-meta">${count} ${count === 1 ? "photo" : "photos"} sorted here</div></div></div>${state.isOwner ? `<button class="ceremony-delete" data-action="delete-ceremony" data-id="${escapeHtml(item.id)}">Remove</button>` : ""}</article>`;
    }).join("");
  }

  function render() {
    renderOverview();
    if (state.event) {
      renderAlbum();
      renderSchedule();
    } else {
      $("#event-access").hidden = true;
    }
  }

  async function loadFaceModels() {
    if (faceApiPromise) return faceApiPromise;
    faceApiPromise = (async () => {
      if (!window.faceapi) throw new Error("Face matching could not load. Check this browser’s internet connection and reload.");
      const api = window.faceapi;
      await Promise.all([
        api.nets.ssdMobilenetv1.loadFromUri(MODEL_URL),
        api.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
        api.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
      ]);
      return api;
    })();
    try {
      return await faceApiPromise;
    } catch (error) {
      faceApiPromise = null;
      throw error;
    }
  }

  function getImage(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("An image could not be opened."));
      image.src = url;
    });
  }

  async function descriptorsFor(file, api) {
    const url = URL.createObjectURL(file);
    try {
      const image = await getImage(url);
      const faces = await api.detectAllFaces(image, new api.SsdMobilenetv1Options({ minConfidence: 0.3 }))
        .withFaceLandmarks().withFaceDescriptors();
      return faces.map(face => Array.from(face.descriptor));
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function addPhotos(files) {
    if (!state.isOwner || !state.event) {
      showToast("Only the event owner can upload photos.");
      return;
    }
    const supported = [...files].filter(file => ["image/jpeg", "image/png", "image/webp"].includes(file.type));
    if (!supported.length) {
      showToast("Choose JPEG, PNG, or WebP photos.");
      return;
    }
    state.uploadBusy = true;
    $("#upload-photos-button").disabled = true;
    let completed = 0;
    try {
      const apiFace = await loadFaceModels();
      for (const [index, file] of supported.entries()) {
        showToast(`Preparing photo ${index + 1} of ${supported.length}…`);
        const descriptors = await descriptorsFor(file, apiFace);
        const form = new FormData();
        form.append("image", file, file.name);
        form.append("name", file.name);
        form.append("capturedAt", await captureTimeFor(file));
        form.append("descriptors", JSON.stringify(descriptors));
        const result = await api(eventApiPath("/photos"), { method: "POST", body: form });
        state.event.photos.push(result.photo);
        state.photos.push(result.photo);
        completed++;
        render();
      }
      showToast(`${completed} ${completed === 1 ? "photo uploaded" : "photos uploaded"} to the shared album.`);
      navigate("album");
    } catch (error) {
      console.error("Photo upload failed.", error);
      showToast(completed
        ? `${completed} photos uploaded; the next upload failed: ${error.message}`
        : `Upload failed: ${error.message}`);
    } finally {
      state.uploadBusy = false;
      $("#upload-photos-button").disabled = !state.isOwner;
    }
  }

  async function refreshPhoto(photoId, input) {
    const photo = state.event.photos.find(item => item.id === photoId);
    if (!photo || !input?.value || !state.isOwner) return;
    const date = new Date(input.value);
    if (Number.isNaN(date.getTime())) {
      showToast("Please enter a valid photo date and time.");
      return;
    }
    try {
      const result = await api(eventApiPath(`/photos/${encodeURIComponent(photoId)}`), {
        method: "PATCH",
        body: { capturedAt: date.toISOString() },
      });
      Object.assign(photo, result.photo);
      render();
    } catch (error) {
      console.error("Could not update the photo time.", error);
      showToast(`Could not update this photo: ${error.message}`);
      render();
    }
  }

  async function deletePhoto(photoId) {
    if (!state.isOwner) return;
    try {
      await api(eventApiPath(`/photos/${encodeURIComponent(photoId)}`), { method: "DELETE" });
      state.event.photos = state.event.photos.filter(item => item.id !== photoId);
      state.photos = state.photos.filter(item => item.id !== photoId);
      render();
      showToast("Photo removed from the shared album.");
    } catch (error) {
      console.error("Could not remove the photo.", error);
      showToast(`Could not remove this photo: ${error.message}`);
    }
  }

  async function deleteEvent() {
    if (!state.event || !state.isOwner) return;
    if (!window.confirm(`Delete “${state.event.name}” and all its uploaded photos? This cannot be undone.`)) return;
    try {
      await api(eventApiPath(), { method: "DELETE" });
      localStorage.removeItem(ownerStorageKey(state.event.id));
      state.event = null;
      state.photos = [];
      state.ownerKey = null;
      state.isOwner = false;
      history.replaceState(null, "", window.location.pathname);
      navigate("overview");
      showToast("Event and its photos were deleted.");
    } catch (error) {
      console.error("Could not delete the event.", error);
      showToast(`Could not delete this event: ${error.message}`);
    }
  }

  async function saveSchedule(ceremonies, successMessage) {
    try {
      const result = await api(eventApiPath("/schedule"), { method: "PUT", body: { ceremonies } });
      state.event = result.event;
      state.photos = result.event.photos;
      render();
      showToast(successMessage);
    } catch (error) {
      console.error("Could not update the event schedule.", error);
      showToast(`Schedule was not saved: ${error.message}`);
    }
  }

  async function selectSelfie(file) {
    if (!file || !file.type.startsWith("image/")) {
      showToast("Choose an image for your selfie.");
      return;
    }
    if (state.selfieUrl) URL.revokeObjectURL(state.selfieUrl);
    state.selfie = file;
    state.selfieUrl = URL.createObjectURL(file);
    const preview = $("#selfie-preview");
    preview.classList.add("has-selfie");
    preview.innerHTML = `<img src="${state.selfieUrl}" alt="Selected selfie"><span class="selfie-label">Selfie ready to scan</span>`;
    updateFindButton();
    $("#scan-status").textContent = "";
  }

  function updateFindButton() {
    $("#find-submit").disabled = !state.selfie || !$("#consent-check").checked || state.scanBusy;
  }

  function setScanStatus(message) {
    $("#scan-status").textContent = message;
  }

  async function findMatches() {
    if (state.scanBusy || !state.selfie || !state.event) return;
    if (!$("#consent-check").checked) return;
    if (!state.event.photos.length) {
      showToast("The event owner has not uploaded photos yet.");
      return;
    }
    state.scanBusy = true;
    updateFindButton();
    $("#matches-section").hidden = true;
    try {
      setScanStatus("Preparing a temporary face signature on this device…");
      const apiFace = await loadFaceModels();
      const selfieImage = await getImage(state.selfieUrl);
      const detection = await apiFace.detectSingleFace(selfieImage, new apiFace.SsdMobilenetv1Options({ minConfidence: 0.35 }))
        .withFaceLandmarks().withFaceDescriptor();
      if (!detection) throw new Error("We couldn’t find a face in that selfie. Try a well-lit, front-facing photo.");
      setScanStatus("Searching the shared event album…");
      const result = await api(eventApiPath("/search"), {
        method: "POST",
        ownerKey: "",
        body: { descriptor: Array.from(detection.descriptor), consent: true },
      });
      const matches = result.matches;
      $("#match-count").textContent = `${matches.length} ${matches.length === 1 ? "photo" : "photos"} found`;
      const groups = new Map();
      for (const photo of matches) {
        const label = photo.ceremonyName || "Other moments";
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label).push(photo);
      }
      const markup = [...groups].map(([name, photos]) => `<div class="match-group-heading"><strong>${escapeHtml(name)}</strong><span>${photos.length} ${photos.length === 1 ? "photo" : "photos"}</span></div>${photos.map(photo => photoCard(photo, true)).join("")}`).join("");
      $("#matches-grid").innerHTML = matches.length
        ? markup
        : `<div class="empty-state"><div class="empty-icon">⌕</div><h3>No matches this time</h3><p>Try a clearer selfie, or ask the owner whether all event photos have finished uploading.</p></div>`;
      $("#matches-section").hidden = false;
      setScanStatus(`Done — ${matches.length} ${matches.length === 1 ? "photo" : "photos"} found. Matches can be imperfect, so check the results.`);
      $("#matches-section").scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) {
      console.error("The face search could not be completed.", error);
      setScanStatus(error.message || "The face search could not be completed. Please try again.");
    } finally {
      state.scanBusy = false;
      updateFindButton();
    }
  }

  async function createEvent(formElement) {
    const form = new FormData(formElement);
    const result = await api("/api/events", {
      method: "POST",
      ownerKey: "",
      body: {
        name: String(form.get("name")).trim(),
        date: String(form.get("date") || ""),
        place: String(form.get("place") || "").trim(),
      },
    });
    state.event = result.event;
    state.photos = [];
    state.ownerKey = result.ownerKey;
    state.isOwner = true;
    localStorage.setItem(ownerStorageKey(state.event.id), state.ownerKey);
    history.replaceState(null, "", `${window.location.pathname}?event=${encodeURIComponent(state.event.id)}`);
    $("#event-dialog").close();
    render();
    navigate("album");
    populateShareDialog();
  }

  async function claimOwnerAccess(formElement) {
    const form = new FormData(formElement);
    const key = String(form.get("ownerKey") || "").trim();
    try {
      await api(eventApiPath("/verify-owner"), { method: "POST", ownerKey: key });
      localStorage.setItem(ownerStorageKey(state.event.id), key);
      state.ownerKey = key;
      state.isOwner = true;
      $("#owner-access-dialog").close();
      render();
      showToast("Owner access verified on this browser.");
    } catch (error) {
      showToast(`Owner access was not verified: ${error.message}`);
    }
  }

  async function loadEventFromLink() {
    const eventId = new URLSearchParams(window.location.search).get("event");
    if (!eventId) {
      render();
      return;
    }
    try {
      const result = await api(`/api/events/${encodeURIComponent(eventId)}`);
      state.event = result.event;
      state.photos = result.event.photos;
      const savedKey = localStorage.getItem(ownerStorageKey(eventId));
      if (savedKey) {
        try {
          await api(eventApiPath("/verify-owner"), { method: "POST", ownerKey: savedKey });
          state.ownerKey = savedKey;
          state.isOwner = true;
        } catch (error) {
          if (error.status === 401 || error.status === 403) localStorage.removeItem(ownerStorageKey(eventId));
          else throw error;
        }
      }
      navigate("album");
    } catch (error) {
      console.error("Could not open this event link.", error);
      render();
      showToast(`Could not open this event: ${error.message}`);
    }
  }

  document.addEventListener("click", event => {
    const nav = event.target.closest("[data-view]");
    if (nav) {
      navigate(nav.dataset.view);
      return;
    }
    const viewLink = event.target.closest("[data-view-link]");
    if (viewLink) {
      navigate(viewLink.dataset.viewLink);
      return;
    }
    const action = event.target.closest("[data-action]");
    if (!action) return;
    switch (action.dataset.action) {
      case "create-event": openEventDialog(); break;
      case "upload-photos": if (state.isOwner) $("#photos-input").click(); break;
      case "add-ceremony": openCeremonyDialog(); break;
      case "close-dialog": action.closest("dialog").close(); break;
      case "delete-photo": deletePhoto(action.dataset.id); break;
      case "delete-event": deleteEvent(); break;
      case "delete-ceremony": {
        const remaining = state.event.ceremonies.filter(item => item.id !== action.dataset.id);
        saveSchedule(remaining, "Ceremony removed. Matching photos are now unsorted.");
        break;
      }
      case "copy-event-link": copyText(eventShareUrl(), "Guest link"); break;
      case "copy-owner-key": if (state.ownerKey) copyText(state.ownerKey, "Owner key"); break;
      case "show-owner-key": populateShareDialog(); break;
      case "claim-owner":
        $("#owner-access-form").reset();
        $("#owner-access-dialog").showModal();
        break;
    }
  });

  $("#event-form").addEventListener("submit", async event => {
    event.preventDefault();
    try {
      await createEvent(event.currentTarget);
    } catch (error) {
      console.error("Could not create the event album.", error);
      showToast(`Could not create the album: ${error.message}`);
    }
  });

  $("#owner-access-form").addEventListener("submit", async event => {
    event.preventDefault();
    await claimOwnerAccess(event.currentTarget);
  });

  $("#ceremony-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (!state.isOwner) return;
    const form = new FormData(event.currentTarget);
    const start = new Date(String(form.get("start")));
    const end = new Date(String(form.get("end")));
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
      showToast("The end time needs to be later than the start time.");
      return;
    }
    const ceremony = {
      id: crypto.randomUUID(),
      name: String(form.get("name")).trim(),
      start: start.toISOString(),
      end: end.toISOString(),
    };
    await saveSchedule([...state.event.ceremonies, ceremony], "Ceremony saved. Matching photos are sorted automatically.");
    $("#ceremony-dialog").close();
  });

  $("#photos-input").addEventListener("change", event => {
    addPhotos(event.target.files);
    event.target.value = "";
  });
  $("#ceremony-filter").addEventListener("change", renderAlbum);
  $("#photo-grid").addEventListener("change", event => {
    const photoId = event.target.dataset.photoTime;
    if (photoId) refreshPhoto(photoId, event.target);
  });
  $("#selfie-input").addEventListener("change", event => selectSelfie(event.target.files[0]));
  $("#choose-selfie").addEventListener("click", () => $("#selfie-input").click());
  $("#consent-check").addEventListener("change", updateFindButton);
  $("#find-submit").addEventListener("click", findMatches);

  for (const target of [$("#view-album"), $("#view-overview")]) {
    target.addEventListener("dragover", event => {
      if (state.isOwner && event.dataTransfer.types.includes("Files")) {
        event.preventDefault();
        target.classList.add("is-drop-target");
      }
    });
    target.addEventListener("dragleave", event => {
      if (!target.contains(event.relatedTarget)) target.classList.remove("is-drop-target");
    });
    target.addEventListener("drop", event => {
      if (!state.isOwner || !event.dataTransfer.files.length) return;
      event.preventDefault();
      target.classList.remove("is-drop-target");
      addPhotos(event.dataTransfer.files);
    });
  }

  loadEventFromLink();
})();
