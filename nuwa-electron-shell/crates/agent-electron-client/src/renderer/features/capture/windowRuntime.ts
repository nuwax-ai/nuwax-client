import type { CaptureAnnotation, AnnotationPoint, createAnnotationPainter, createAnnotationHistory } from './annotations';
import type { CaptureWindowBridge, CaptureWindowSource, CaptureRect, RecordingControlState } from '../../../shared/features/capture/windowContract';

/** All native-window UI runs inside this closure; no network, node or shared app state. */
export async function mountCaptureWindow(
  makePainter: typeof createAnnotationPainter,
  makeHistory: typeof createAnnotationHistory,
  placeToolbar: (target: CaptureRect | null, area: CaptureRect, size: { width: number; height: number }) => CaptureRect,
  makeIcon: (name: string) => SVGSVGElement,
): Promise<void> {
  const bridge = (window as unknown as { NuwaxCaptureWindow: CaptureWindowBridge }).NuwaxCaptureWindow;
  const config = await bridge.init();
  if (!config) return;
  document.body.replaceChildren();
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
    const el = document.createElement(tag); if (cls) el.className = cls; if (text) el.textContent = text; return el;
  };
  const buttonVisual = (button: HTMLButtonElement, icon: string | null, label: string, showText = false) => {
    button.title = label; button.setAttribute('aria-label', label);
    button.classList.toggle('iconOnly', !showText);
    button.replaceChildren(...(icon ? [makeIcon(icon)] : []));
    if (showText) button.append(node('span', '', label));
  };
  if (config.kind === 'border') {
    document.body.className = 'border';
    bridge.onState((state) => { document.body.dataset.state = state.state; });
    return;
  }
  const labels = config.labels;
  document.title = config.kind === 'selection' && config.mode === 'still' ? labels.screenshot : labels.record;
  if (config.kind === 'controls') {
    document.body.className = 'controlBody';
    const bar = node('div', 'controlBar');
    const status = node('span', 'status'); const timer = node('strong', 'timer');
    const timing = node('div', 'timing'); const remainingTime = node('small', 'remainingTime');
    timing.append(timer, remainingTime);
    const pause = node('button', '', labels.pause); const stop = node('button', 'danger', labels.stop);
    const cancel = node('button', '', labels.cancel);
    buttonVisual(stop, 'stop', labels.stop, true); buttonVisual(cancel, 'cancel', labels.cancel);
    bar.append(status, timing, pause, stop, cancel); document.body.append(bar);
    if (config.presentation === 'preview') document.body.append(node('div', 'dockHint', labels.linuxRecordingHint));
    let current = config.state;
    const update = (state: RecordingControlState) => {
      current = state;
      bar.dataset.state = state.state;
      status.textContent = labels[state.state];
      const seconds = Math.floor(Math.max(0, state.elapsedMs) / 1000);
      timer.textContent = state.state === 'countdown' ? String(state.countdown ?? 3) : `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
      remainingTime.textContent = '';
      if (state.state !== 'countdown' && state.state !== 'encoding' && state.maxDurationMs !== undefined) {
        const remaining = Math.ceil(Math.max(0, state.maxDurationMs - state.elapsedMs) / 1000);
        remainingTime.textContent = `${labels.remaining} ${String(Math.floor(remaining / 60)).padStart(2, '0')}:${String(remaining % 60).padStart(2, '0')}`;
      }
      const pauseIcon = state.state === 'paused' ? 'resume' : 'pause';
      if (pause.dataset.icon !== pauseIcon) {
        buttonVisual(pause, pauseIcon, labels[pauseIcon]); pause.dataset.icon = pauseIcon;
      }
      pause.disabled = !['recording', 'paused'].includes(state.state);
      stop.disabled = state.state === 'encoding' || state.state === 'countdown';
    };
    pause.onclick = () => bridge.action(current.state === 'paused' ? 'resume' : 'pause');
    stop.onclick = () => bridge.action('stop'); cancel.onclick = () => bridge.action('cancel');
    document.onkeydown = (e) => { if (e.key === 'Escape') bridge.action('cancel'); };
    bridge.onState(update); update(config.state); return;
  }
  document.oncontextmenu = (event) => {
    event.preventDefault();
    bridge.action('cancel');
  };
  const captureActions = config.actions ?? [];
  let captureMode = config.mode;
  let captureAction = config.action ?? (config.mode === 'record' ? 'mp4' : 'screenshot');
  const recordingActions = captureActions.filter(action => action !== 'screenshot');
  let recordingAction = captureAction === 'screenshot' ? recordingActions[0] ?? 'mp4' : captureAction;
  const previewPresentation = config.presentation !== undefined;
  const desktopSourcePreview = config.presentation === 'desktop-source';
  const workArea = config.workArea;
  const painter = makePainter();
  const history = makeHistory<CaptureAnnotation>();
  let frame = config.image;
  const displayFrame = config.image;
  let image = new Image();
  let mode: 'screen' | 'window' | 'region' = 'region';
  let crop: CaptureRect | null = null;
  let tool: CaptureAnnotation['tool'] | 'select' | null = null;
  const annotationTools = ['rectangle', 'ellipse', 'line', 'arrow', 'pen', 'text', 'mosaic'] as const;
  let active: CaptureAnnotation | null = null;
  let selectedIndex: number | null = null;
  let annotationDrag: { index: number; original: CaptureAnnotation; start: AnnotationPoint; handle: number | null; moved: boolean } | null = null;
  let propertyChange: { index: number; value: CaptureAnnotation } | null = null;
  let drag: { x: number; y: number } | null = null;
  type CropEdge = { x: -1 | 0 | 1; y: -1 | 0 | 1 };
  let cropDrag: { original: CaptureRect; start: AnnotationPoint; edge: CropEdge | null } | null = null;
  // Window rectangles of this display's frozen frame; undefined where desktop geometry is unknown.
  const regions = previewPresentation ? undefined : config.regions;
  let hover: CaptureRect | null = null;
  let press: { point: { x: number; y: number }; clientX: number; clientY: number } | null = null;
  let busy = false;
  let sourceError = '';
  const viewport = node('div', 'viewport');
  const canvas = node('canvas', 'frame'); const mask = node('canvas', 'mask');
  const context = canvas.getContext('2d')!;
  const maskContext = mask.getContext('2d')!;
  viewport.append(canvas, mask); document.body.append(viewport);
  const top = node('div', 'toolbar top');
  const toolBar = node('div', 'toolbar tools');
  const toolGroup = node('div', 'toolGroup'), historyGroup = node('div', 'historyGroup');
  toolBar.append(toolGroup, historyGroup);
  const properties = node('div', 'toolbar properties');
  const styleCaption = node('span', 'styleCaption');
  const palette = node('div', 'palette');
  properties.append(styleCaption, palette);
  const modeGroup = node('div', 'modeGroup'), actionGroup = node('div', 'actionGroup');
  top.append(modeGroup);
  const captureModes = node('div', 'toolbar captureModes');
  const captureTabs = node('div', 'captureTabs');
  captureModes.append(captureTabs, top);
  const recordingPanel = node('div', 'recordingPanel');
  const formatOptions = node('div', 'formatOptions');
  formatOptions.setAttribute('role', 'radiogroup'); formatOptions.setAttribute('aria-label', labels.format);
  recordingPanel.append(node('div', 'recordingHeading', labels.recordMode), formatOptions);
  toolBar.append(actionGroup);
  const dock = node('div', 'selectionDock'); dock.append(toolBar, properties, recordingPanel);
  const hint = node('div', 'hint', labels.selectHint);
  const tooltip = node('div', 'tooltip'); tooltip.hidden = true; tooltip.setAttribute('role', 'tooltip');
  const dimensions = node('div', 'dimensions');
  const magnifier = node('div', 'magnifier');
  const magnifierPreview = node('canvas', 'magnifierPreview'); magnifierPreview.width = 180; magnifierPreview.height = 180;
  const pixelPosition = node('div', 'pixelPosition');
  const pixelColor = node('div', 'pixelColor'), pixelSwatch = node('span', 'pixelSwatch'), pixelRgb = node('span', 'pixelRgb');
  pixelColor.append(pixelSwatch, pixelRgb);
  magnifier.append(magnifierPreview, pixelPosition, pixelColor);
  // Read one original pixel, without allocating another full-resolution screen buffer.
  const pixelSample = node('canvas'); pixelSample.width = pixelSample.height = 1;
  const pixelContext = pixelSample.getContext('2d', { willReadFrequently: true })!;
  const textInput = node('textarea', 'textInput'); textInput.placeholder = labels.textHint;
  textInput.rows = 1; textInput.wrap = 'off'; textInput.setAttribute('aria-label', labels.textHint);
  textInput.style.userSelect = 'text';
  let pendingText: CaptureAnnotation | null = null;
  let pendingTextIndex: number | null = null;
  document.body.append(captureModes, dock, hint, dimensions, magnifier, textInput, tooltip);
  if (config.recordingHint) document.body.append(node('div', 'recordingNotice', config.recordingHint));
  const sourceGrid = node('div', 'sourceGrid'); document.body.append(sourceGrid);
  const buttons: Record<string, HTMLButtonElement> = {};
  const button = (parent: HTMLElement, key: string, title: string, action: () => void) => {
    const b = node('button'); b.dataset.action = key; b.onclick = action;
    buttonVisual(b, key === 'confirm' && captureMode === 'record' ? null : key, title, ['screen', 'window', 'region', 'confirm'].includes(key));
    buttons[key] = b; parent.append(b); return b;
  };
  function hideTooltip() { tooltip.hidden = true; }
  function showTooltip(target: EventTarget | null) {
    if (!(target instanceof Element) || drag || active || dock.style.visibility === 'hidden') return;
    const button = target.closest('button');
    if (!button || !dock.contains(button) || button.disabled) { hideTooltip(); return; }
    const label = button.getAttribute('aria-label');
    if (!label) return;
    const shortcut = button.dataset.action === 'confirm' ? 'Enter' : button.dataset.action === 'cancel' ? 'Esc'
      : button.dataset.action === 'line' ? labels.lineHint : '';
    tooltip.textContent = shortcut ? `${label} · ${shortcut}` : label;
    const display = displayFrame.selection.displayBounds;
    const area = previewPresentation ? { x: 0, y: 0, width: innerWidth, height: innerHeight }
      : { ...workArea, x: workArea.x - (display?.x ?? 0), y: workArea.y - (display?.y ?? 0) };
    tooltip.style.maxWidth = `${Math.max(1, area.width - 16)}px`;
    tooltip.hidden = false;
    const anchor = button.getBoundingClientRect();
    const minX = area.x + 8, maxX = area.x + area.width - tooltip.offsetWidth - 8;
    const minY = area.y + 8, maxY = area.y + area.height - tooltip.offsetHeight - 8;
    const above = anchor.top - tooltip.offsetHeight - 7;
    tooltip.style.left = `${Math.max(minX, Math.min(maxX, anchor.x + (anchor.width - tooltip.offsetWidth) / 2))}px`;
    tooltip.style.top = `${Math.max(minY, Math.min(maxY, above >= minY ? above : anchor.bottom + 7))}px`;
  }
  dock.addEventListener('pointerover', (e) => showTooltip(e.target));
  dock.addEventListener('pointerleave', hideTooltip);
  dock.addEventListener('pointerdown', hideTooltip);
  dock.addEventListener('focusin', (e) => showTooltip(e.target));
  dock.addEventListener('focusout', hideTooltip);
  function bounds() { return canvas.getBoundingClientRect(); }
  function point(e: MouseEvent) {
    const r = bounds();
    return { x: Math.max(0, Math.min(frame.width, (e.clientX - r.x) * frame.width / r.width)), y: Math.max(0, Math.min(frame.height, (e.clientY - r.y) * frame.height / r.height)) };
  }
  function rect(a: { x: number; y: number }, b: { x: number; y: number }): CaptureRect {
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return { x: Math.round(x), y: Math.round(y), width: Math.round(Math.max(a.x, b.x)) - Math.round(x), height: Math.round(Math.max(a.y, b.y)) - Math.round(y) };
  }
  function clipped(p: { x: number; y: number }) {
    if (!crop) return p;
    return { x: Math.max(crop.x, Math.min(crop.x + crop.width, p.x)), y: Math.max(crop.y, Math.min(crop.y + crop.height, p.y)) };
  }
  const pixelScale = () => frame.width / bounds().width;
  function cropHandles() {
    if (!crop) return [];
    const positions: CropEdge[] = [{ x: -1, y: -1 }, { x: 0, y: -1 }, { x: 1, y: -1 }, { x: 1, y: 0 },
      { x: 1, y: 1 }, { x: 0, y: 1 }, { x: -1, y: 1 }, { x: -1, y: 0 }];
    return positions.map(edge => ({ edge, x: crop!.x + (edge.x + 1) * crop!.width / 2, y: crop!.y + (edge.y + 1) * crop!.height / 2 }));
  }
  function hitCropEdge(p: AnnotationPoint): CropEdge | null {
    if (!crop) return null;
    const radius = 7 * pixelScale();
    const handle = cropHandles().find(h => Math.abs(h.x - p.x) <= radius && Math.abs(h.y - p.y) <= radius);
    if (handle) return handle.edge;
    const x = Math.abs(p.x - crop.x) <= radius ? -1 : Math.abs(p.x - crop.x - crop.width) <= radius ? 1 : 0;
    const y = Math.abs(p.y - crop.y) <= radius ? -1 : Math.abs(p.y - crop.y - crop.height) <= radius ? 1 : 0;
    return (x || y) && p.x >= crop.x - radius && p.x <= crop.x + crop.width + radius
      && p.y >= crop.y - radius && p.y <= crop.y + crop.height + radius ? { x, y } : null;
  }
  function insideCrop(p: AnnotationPoint) {
    return crop && p.x >= crop.x && p.x <= crop.x + crop.width && p.y >= crop.y && p.y <= crop.y + crop.height;
  }
  function adjustCrop(p: AnnotationPoint) {
    if (!cropDrag) return;
    const { original, start, edge } = cropDrag;
    if (!edge) {
      crop = { ...original,
        x: Math.max(0, Math.min(frame.width - original.width, Math.round(original.x + p.x - start.x))),
        y: Math.max(0, Math.min(frame.height - original.height, Math.round(original.y + p.y - start.y))) };
      return;
    }
    let left = original.x, top = original.y, right = left + original.width, bottom = top + original.height;
    if (edge.x === -1) left = Math.min(right - 1, Math.round(p.x));
    if (edge.x === 1) right = Math.max(left + 1, Math.round(p.x));
    if (edge.y === -1) top = Math.min(bottom - 1, Math.round(p.y));
    if (edge.y === 1) bottom = Math.max(top + 1, Math.round(p.y));
    crop = { x: left, y: top, width: right - left, height: bottom - top };
  }
  function cropCursor(edge: CropEdge) {
    return edge.x === 0 ? 'ns-resize' : edge.y === 0 ? 'ew-resize' : edge.x === edge.y ? 'nwse-resize' : 'nesw-resize';
  }
  function selectedAnnotation() {
    if (selectedIndex === null) return null;
    return annotationDrag && active ? active : propertyChange?.value ?? history.values()[selectedIndex] ?? null;
  }
  function handles(annotation: CaptureAnnotation) {
    if (annotation.tool === 'text') return [];
    if (annotation.tool === 'line' || annotation.tool === 'arrow') return [annotation.points[0], annotation.points[annotation.points.length - 1]];
    const b = painter.bounds(context, annotation);
    return [{ x: b.x, y: b.y }, { x: b.x + b.width, y: b.y }, { x: b.x + b.width, y: b.y + b.height }, { x: b.x, y: b.y + b.height }];
  }
  function hitHandle(p: AnnotationPoint): number | null {
    const annotation = selectedAnnotation();
    if (!annotation) return null;
    const index = handles(annotation).findIndex(h => Math.hypot(h.x - p.x, h.y - p.y) <= 7 * pixelScale());
    return index < 0 ? null : index;
  }
  function hitAnnotation(p: AnnotationPoint): number | null {
    if (!crop || p.x < crop.x || p.x > crop.x + crop.width || p.y < crop.y || p.y > crop.y + crop.height) return null;
    const annotations = history.values();
    for (let i = annotations.length - 1; i >= 0; i--) {
      if (painter.hitTest(context, annotations[i], p, 5 * pixelScale())) return i;
    }
    return null;
  }
  function syncProperties(annotation: CaptureAnnotation) {
    color.value = annotation.color;
    width.value = String(annotation.width / pixelScale());
    if (annotation.tool === 'text') fontSize.value = String(Math.round((annotation.fontSize ?? Math.max(12, annotation.width * 7)) / pixelScale()));
  }
  function placeDock() {
    hideTooltip();
    const r = bounds();
    const toClient = (target: CaptureRect | null) => target ? { x: r.x + target.x / frame.width * r.width, y: r.y + target.y / frame.height * r.height,
      width: target.width / frame.width * r.width, height: target.height / frame.height * r.height } : null;
    const selected = toClient(crop);
    const display = displayFrame.selection.displayBounds;
    const area = previewPresentation ? { x: 0, y: 0, width: innerWidth, height: innerHeight }
      : { ...workArea, x: workArea.x - (display?.x ?? 0), y: workArea.y - (display?.y ?? 0) };
    dock.style.maxWidth = `${Math.max(1, area.width - 24)}px`;
    captureModes.style.maxWidth = `${Math.max(1, area.width - 24)}px`;
    captureModes.style.left = `${area.x + area.width / 2}px`;
    captureModes.style.top = `${area.y + 12}px`;
    const position = placeToolbar(selected, area, { width: dock.offsetWidth, height: dock.offsetHeight });
    dock.style.left = `${position.x}px`; dock.style.top = `${position.y}px`;
    // Hide while drawing so the controls cannot intercept the pointer or obscure
    // the area being selected. They reappear beside the final selection on release.
    dock.style.visibility = drag || cropDrag || active ? 'hidden' : 'visible';
    hint.hidden = Boolean(crop) && !sourceError;
    hint.style.left = `${area.x + area.width / 2}px`;
    hint.style.top = `${Math.max(area.y + 12, position.y - hint.offsetHeight - 12)}px`;
    const labelled = toClient(crop ?? hover);
    if (labelled) {
      const x = Math.max(area.x + 4, Math.min(area.x + area.width - dimensions.offsetWidth - 4, labelled.x));
      const minY = area.y + 4, maxY = area.y + area.height - dimensions.offsetHeight - 4;
      const candidates = [labelled.y - dimensions.offsetHeight - 6, labelled.y + labelled.height + 6, labelled.y + 6]
        .map(y => Math.max(minY, Math.min(maxY, y)));
      const y = candidates.find(y => x + dimensions.offsetWidth <= position.x || x >= position.x + position.width
        || y + dimensions.offsetHeight <= position.y || y >= position.y + position.height);
      // 底边选区的面板会翻到上方，尺寸标签同步让位，避免透在工具栏后面。
      dimensions.hidden = y === undefined;
      dimensions.style.left = `${x}px`; dimensions.style.top = `${y ?? candidates[0]}px`;
    }
  }
  function draw() {
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, frame.width, frame.height);
    if (crop) { context.save(); context.beginPath(); context.rect(crop.x, crop.y, crop.width, crop.height); context.clip(); }
    history.values().forEach((annotation, index) => {
      if (index === pendingTextIndex) return;
      painter.draw(context, annotationDrag?.index === index && active ? active : propertyChange?.index === index ? propertyChange.value : annotation);
    });
    if (active && !annotationDrag) painter.draw(context, active);
    if (crop) context.restore();
    maskContext.clearRect(0, 0, mask.width, mask.height);
    maskContext.fillStyle = 'rgba(0,0,0,.48)';
    maskContext.fillRect(0, 0, mask.width, mask.height);
    if (crop) {
      maskContext.clearRect(crop.x, crop.y, crop.width, crop.height);
      maskContext.strokeStyle = '#36d5ae'; maskContext.lineWidth = Math.max(1, frame.width / bounds().width);
      maskContext.strokeRect(crop.x, crop.y, crop.width, crop.height);
      if (!busy) {
        const scale = pixelScale();
        maskContext.fillStyle = '#fff';
        for (const handle of cropHandles()) {
          maskContext.fillRect(handle.x - 3 * scale, handle.y - 3 * scale, 6 * scale, 6 * scale);
          maskContext.strokeRect(handle.x - 3 * scale, handle.y - 3 * scale, 6 * scale, 6 * scale);
        }
      }
      dimensions.textContent = `${crop.width} × ${crop.height} px`;
    } else if (hover) {
      // Inset so a full-display candidate keeps its whole outline on screen.
      const line = 3 * pixelScale();
      maskContext.clearRect(hover.x, hover.y, hover.width, hover.height);
      maskContext.strokeStyle = '#36d5ae'; maskContext.lineWidth = line;
      maskContext.strokeRect(hover.x + line / 2, hover.y + line / 2, Math.max(0, hover.width - line), Math.max(0, hover.height - line));
      dimensions.textContent = `${hover.width} × ${hover.height} px`;
    }
    const selected = selectedAnnotation();
    if (selected && !pendingText) {
      const b = painter.bounds(context, selected), scale = pixelScale();
      maskContext.save(); maskContext.strokeStyle = '#36d5ae'; maskContext.lineWidth = scale;
      maskContext.setLineDash([4 * scale, 3 * scale]); maskContext.strokeRect(b.x, b.y, b.width, b.height);
      maskContext.setLineDash([]); maskContext.fillStyle = '#fff';
      for (const handle of handles(selected)) {
        maskContext.fillRect(handle.x - 3 * scale, handle.y - 3 * scale, 6 * scale, 6 * scale);
        maskContext.strokeRect(handle.x - 3 * scale, handle.y - 3 * scale, 6 * scale, 6 * scale);
      }
      maskContext.restore();
    }
    dimensions.hidden = !crop && !hover;
    toolBar.hidden = !crop || captureMode === 'record';
    recordingPanel.hidden = captureMode !== 'record';
    dock.hidden = !crop && captureMode === 'still';
    dock.classList.toggle('recordingDock', captureMode === 'record');
    const actionParent = captureMode === 'record' ? recordingPanel : toolBar;
    if (actionGroup.parentElement !== actionParent) actionParent.insertBefore(actionGroup, captureMode === 'record' ? formatOptions : null);
    buttons.confirm.disabled = !crop || crop.width < 1 || crop.height < 1 || busy || Boolean(drag || cropDrag || annotationDrag || active);
    buttons.save.hidden = captureMode !== 'still'; buttons.save.disabled = buttons.confirm.disabled;
    buttons.undo.disabled = !history.canUndo(); buttons.redo.disabled = !history.canRedo();
    buttons.deleteAnnotation.disabled = selectedIndex === null;
    const styleTool = pendingText?.tool ?? selected?.tool ?? (tool === 'select' ? null : tool);
    properties.hidden = !crop || captureMode === 'record' || !styleTool;
    if (styleTool && styleCaption.dataset.tool !== styleTool) {
      styleCaption.dataset.tool = styleTool;
      styleCaption.replaceChildren(makeIcon(styleTool), node('span', '', labels[styleTool]));
    }
    fontControl.hidden = styleTool !== 'text'; widthControl.hidden = styleTool === 'text';
    palette.hidden = styleTool === 'mosaic'; color.disabled = styleTool === 'mosaic';
    widthValue.value = `${width.value} px`;
    for (const swatch of swatches) {
      const chosen = swatch.dataset.color === color.value;
      swatch.classList.toggle('selected', chosen); swatch.setAttribute('aria-pressed', String(chosen));
    }
    for (const preset of fontPresets) {
      const chosen = Number(preset.dataset.size) === Number(fontSize.value);
      preset.classList.toggle('selected', chosen); preset.setAttribute('aria-pressed', String(chosen));
    }
    for (const key of ['screen', 'window', 'region', 'select', ...annotationTools]) {
      const selected = ['screen', 'window', 'region'].includes(key) ? mode === key : tool === key;
      buttons[key].classList.toggle('selected', selected); buttons[key].setAttribute('aria-pressed', String(selected));
    }
    for (const [key, b] of Object.entries(buttons)) {
      if (!key.startsWith('mode-') && !key.startsWith('format-')) continue;
      const selected = key === 'mode-record' ? captureMode === 'record' : key === 'mode-screenshot' ? captureMode === 'still' : key === `format-${captureAction}`;
      b.classList.toggle('selected', selected);
      if (key.startsWith('format-')) { b.setAttribute('aria-checked', String(selected)); b.tabIndex = selected ? 0 : -1; }
      else b.setAttribute('aria-pressed', String(selected));
      b.disabled = busy || Boolean(drag || cropDrag || annotationDrag || active);
    }
    hint.textContent = sourceError || (crop ? labels.annotationHint : detecting() ? labels.windowSelectHint : labels.selectHint);
    placeDock();
  }
  function finishText(commit = true) {
    const operation = pendingText;
    if (!operation) return;
    const index = pendingTextIndex, text = textInput.value;
    pendingText = null; pendingTextIndex = null;
    if (commit) {
      if (index === null && text.trim()) { selectedIndex = history.values().length; history.push({ ...operation, text }); }
      else if (index !== null) {
        const original = history.values()[index];
        if (!text.trim()) { history.replace(index, null); selectedIndex = null; }
        else if (text !== original.text || operation.fontSize !== original.fontSize || operation.color !== original.color) history.replace(index, { ...operation, text });
      }
    }
    textInput.value = ''; textInput.style.display = 'none'; textInput.blur(); draw();
  }
  function placeTextInput() {
    if (!pendingText) return;
    const scale = pixelScale(), r = bounds(), point = pendingText.points[0];
    const size = (pendingText.fontSize ?? Math.max(12, pendingText.width * 7)) / scale;
    textInput.style.font = `${size}px sans-serif`; textInput.style.lineHeight = '1.2';
    textInput.style.color = pendingText.color;
    const channels = pendingText.color.match(/[a-f\d]{2}/gi)?.map(value => parseInt(value, 16)) ?? [255, 255, 255];
    const brightness = channels[0] * .299 + channels[1] * .587 + channels[2] * .114;
    textInput.style.backgroundColor = brightness < 135 ? '#f3f6fa' : '#18222f';
    textInput.style.textShadow = 'none';
    const text = textInput.value || textInput.placeholder;
    textInput.style.width = `${Math.min(innerWidth - 16, Math.ceil(Math.max(180, painter.bounds(context, { ...pendingText, text }).width / scale + 22)))}px`;
    const height = Math.ceil(text.split('\n').length * size * 1.2 + 14);
    textInput.style.height = `${Math.min(innerHeight - 16, height)}px`;
    // Classic scrollbars take space inside the border box. A long line must
    // retain its full line height even when the viewport caps the input width.
    const scrollbarHeight = textInput.offsetHeight - textInput.clientHeight - 4;
    if (scrollbarHeight > 0) textInput.style.height = `${Math.min(innerHeight - 16, height + scrollbarHeight)}px`;
    textInput.style.left = `${Math.max(0, Math.min(innerWidth - textInput.offsetWidth, r.x + point.x / scale - 7))}px`;
    textInput.style.top = `${Math.max(0, Math.min(innerHeight - textInput.offsetHeight, r.y + point.y / scale - 7))}px`;
  }
  function beginText(annotation: CaptureAnnotation, index: number | null) {
    pendingText = { ...annotation }; pendingTextIndex = index; selectedIndex = index; tool = 'text';
    syncProperties(annotation); textInput.value = annotation.text ?? ''; textInput.style.display = 'block';
    placeTextInput(); draw(); textInput.focus({ preventScroll: true });
    if (index !== null) textInput.select();
  }
  function finishPropertyChange() {
    if (!propertyChange) return;
    const original = history.values()[propertyChange.index], value = propertyChange.value;
    if (original.color !== value.color || original.width !== value.width || original.fontSize !== value.fontSize) history.replace(propertyChange.index, value);
    propertyChange = null;
  }
  function changeProperties(patch: Partial<Pick<CaptureAnnotation, 'color' | 'width' | 'fontSize'>>) {
    if (pendingText) { pendingText = { ...pendingText, ...patch }; placeTextInput(); }
    else if (selectedIndex !== null) propertyChange = { index: selectedIndex, value: { ...(propertyChange?.value ?? history.values()[selectedIndex]), ...patch } };
    draw();
  }
  function stepHistory(redo = false) {
    finishText(); finishPropertyChange(); selectedIndex = null;
    redo ? history.redo() : history.undo(); draw();
  }
  function deleteSelected() {
    finishText(); finishPropertyChange();
    if (selectedIndex !== null) history.replace(selectedIndex, null);
    selectedIndex = null; draw();
  }
  textInput.onblur = () => finishText();
  textInput.oninput = () => placeTextInput();
  textInput.onkeydown = (e) => {
    e.stopPropagation();
    // 候选词确认的 Enter 必须交给输入法，不能提前结束文字标注。
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); finishText(e.key === 'Enter'); }
  };
  function clear() { finishText(false); propertyChange = null; selectedIndex = null; annotationDrag = null; cropDrag = null; history.clear(); active = null; tool = null; hover = null; press = null; magnifier.hidden = true; }
  /** Hover detection runs only over this display's own frozen frame, before any selection exists. */
  function detecting() { return regions !== undefined && mode === 'region' && !crop && !drag && frame.selection.sourceId === displayFrame.selection.sourceId; }
  function updateHover(p: { x: number; y: number }) {
    const next = regions!.find(r => p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height)
      ?? { x: 0, y: 0, width: frame.width, height: frame.height };
    if (hover && hover.x === next.x && hover.y === next.y && hover.width === next.width && hover.height === next.height) return;
    hover = next; draw();
  }
  function full() { crop = { x: 0, y: 0, width: frame.width, height: frame.height }; clear(); draw(); }
  button(modeGroup, 'screen', previewPresentation && !desktopSourcePreview ? labels.entireSource : labels.screen, () => { void chooseDisplay('screen'); });
  let sourcesLoaded = config.sources.length > 0;
  button(modeGroup, 'window', labels.window, () => { void chooseWindows(); });
  if (previewPresentation) buttons.window.hidden = true;
  button(modeGroup, 'region', labels.region, () => { void chooseDisplay('region'); });
  function chooseAction(action: typeof captureAction) {
    if (busy || drag || cropDrag || annotationDrag || active) return;
    magnifier.hidden = true;
    finishText(); finishPropertyChange(); tool = null; selectedIndex = null;
    captureAction = action; captureMode = action === 'screenshot' ? 'still' : 'record';
    if (action !== 'screenshot') recordingAction = action;
    document.title = captureMode === 'still' ? labels.screenshot : labels.recordMode;
    buttonVisual(buttons.confirm, captureMode === 'record' ? null : 'confirm', captureMode === 'record' ? labels.record : labels.confirm, captureMode === 'record');
    draw();
  }
  if (captureActions.includes('screenshot')) {
    const b = button(captureTabs, 'mode-screenshot', labels.screenshot, () => chooseAction('screenshot'));
    buttonVisual(b, 'camera', labels.screenshot, true);
  }
  if (recordingActions.length) {
    const b = button(captureTabs, 'mode-record', labels.recordMode, () => chooseAction(recordingAction));
    buttonVisual(b, 'video', labels.recordMode, true);
  }
  captureTabs.hidden = !captureActions.length;
  formatOptions.append(node('span', 'formatCaption', labels.format));
  for (const action of recordingActions.length ? recordingActions : [recordingAction]) {
    const b = button(formatOptions, `format-${action}`, action.toUpperCase(), () => chooseAction(action));
    b.replaceChildren(node('span', 'radioMark'), node('span', '', action.toUpperCase()));
    b.classList.remove('iconOnly'); b.setAttribute('role', 'radio');
  }
  formatOptions.onkeydown = (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const choices = [...formatOptions.querySelectorAll('button')].filter(b => !b.disabled);
    if (!choices.length) return;
    event.preventDefault(); event.stopPropagation();
    const index = choices.findIndex(b => b === document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
      : (index + (['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 1) + choices.length) % choices.length;
    choices[next].click(); choices[next].focus();
  };
  button(actionGroup, 'save', labels.save, () => { void confirm(true); });
  button(actionGroup, 'cancel', labels.cancel, () => bridge.action('cancel'));
  async function confirm(save = false) {
    if (!crop || busy || drag || cropDrag || annotationDrag || active || crop.width < 1 || crop.height < 1) return;
    if (save && captureMode !== 'still') return;
    finishText();
    finishPropertyChange();
    busy = true; active = null; sourceError = ''; draw();
    const output = node('canvas'); output.width = crop.width; output.height = crop.height;
    output.getContext('2d')!.drawImage(canvas, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
    try { await bridge.finish({ crop, ...(save ? { save: true } : {}), ...(captureActions.length ? { action: captureAction } : {}), ...(captureMode === 'still' ? { png: output.toDataURL('image/png') } : {}) }); }
    catch { sourceError = save ? labels.saveFailed : labels.loadFailed; }
    finally { busy = false; draw(); }
  }
  const confirmButton = button(actionGroup, 'confirm', captureMode === 'record' ? labels.record : labels.confirm, () => { void confirm(); });
  buttonVisual(confirmButton, captureMode === 'record' ? null : 'confirm', captureMode === 'record' ? labels.record : labels.confirm, captureMode === 'record');
  buttons.confirm.classList.add('primary');
  button(toolGroup, 'select', labels.select, () => { finishText(); finishPropertyChange(); tool = 'select'; draw(); });
  for (const key of annotationTools) {
    button(toolGroup, key, labels[key], () => { finishText(); finishPropertyChange(); selectedIndex = null; tool = tool === key ? 'select' : key; draw(); });
  }
  const swatches = ['#ff3b52', '#f6c445', '#36d5ae', '#4d9fff', '#ffffff'].map(value => {
    const swatch = node('button', 'swatch'); swatch.dataset.color = value;
    swatch.style.backgroundColor = value; swatch.setAttribute('aria-label', `${labels.color} ${value}`);
    // 快捷样式按钮保留文字输入焦点，避免点击时先触发 blur 提交文字。
    swatch.onpointerdown = (e) => e.preventDefault();
    swatch.onclick = () => { color.value = value; changeProperties({ color: value }); finishPropertyChange(); draw(); };
    palette.append(swatch); return swatch;
  });
  const color = node('input'); color.type = 'color'; color.value = '#ff3b52'; color.title = labels.color; color.setAttribute('aria-label', labels.color); palette.append(color);
  const widthControl = node('label', 'widthControl'); widthControl.title = labels.lineWidth;
  const width = node('input'); width.type = 'range'; width.min = '1'; width.max = '8'; width.value = '2'; width.title = labels.lineWidth; width.setAttribute('aria-label', labels.lineWidth);
  const widthValue = node('output', 'widthValue'); widthControl.append(width, widthValue); properties.append(widthControl);
  const fontControl = node('label', 'fontSizeControl'); fontControl.title = labels.fontSize;
  const fontSize = node('input'); fontSize.type = 'number'; fontSize.min = '8'; fontSize.max = '144'; fontSize.value = '14'; fontSize.dataset.action = 'fontSize'; fontSize.setAttribute('aria-label', labels.fontSize);
  fontControl.append(node('span', '', 'Aa'), fontSize);
  const fontPresets = [14, 24, 36].map(value => {
    const preset = node('button', 'fontPreset', String(value)); preset.type = 'button'; preset.dataset.size = String(value);
    preset.setAttribute('aria-label', `${labels.fontSize} ${value}`);
    preset.onpointerdown = (e) => e.preventDefault();
    preset.onclick = () => { fontSize.value = String(value); changeProperties({ fontSize: value * pixelScale() }); finishPropertyChange(); draw(); };
    fontControl.append(preset); return preset;
  });
  properties.append(fontControl);
  color.oninput = () => changeProperties({ color: color.value });
  width.oninput = () => changeProperties({ width: Number(width.value) * pixelScale() });
  fontSize.oninput = () => { const value = Number(fontSize.value); if (Number.isFinite(value) && value >= 8 && value <= 144) changeProperties({ fontSize: value * pixelScale() }); };
  for (const input of [color, width, fontSize]) input.onchange = () => { finishPropertyChange(); draw(); };
  fontSize.onchange = () => {
    const selected = selectedAnnotation(), value = Number(fontSize.value);
    const fallback = selected?.tool === 'text' ? (selected.fontSize ?? Math.max(12, selected.width * 7)) / pixelScale() : 14;
    const normalized = fontSize.value.trim() && Number.isFinite(value) ? Math.round(Math.max(8, Math.min(144, value))) : fallback;
    fontSize.value = String(normalized); changeProperties({ fontSize: normalized * pixelScale() }); finishPropertyChange(); draw();
  };
  button(historyGroup, 'deleteAnnotation', labels.deleteAnnotation, deleteSelected);
  button(historyGroup, 'undo', labels.undo, () => stepHistory());
  button(historyGroup, 'redo', labels.redo, () => stepHistory(true));
  for (const control of dock.querySelectorAll('button')) control.removeAttribute('title');
  sourceGrid.hidden = true;
  renderSources(config.sources);
  function renderSources(sources: CaptureWindowSource[]) {
    sourceGrid.replaceChildren();
    for (const source of sources.filter(s => s.kind === 'window')) {
      const entry = node('button', 'source'); entry.dataset.source = source.id;
      const thumb = node('img'); thumb.src = source.thumbnail;
      entry.append(thumb, node('span', '', source.name));
      entry.onclick = async () => {
        if (busy) return;
        busy = true; sourceError = ''; hint.textContent = labels.loading;
        try {
          const chosen = await bridge.source(source.id);
          if (!chosen) { sourceError = labels.loadFailed; return; }
          frame = chosen; sourceGrid.hidden = true;
          await loadImage(); full();
        } catch { sourceError = labels.loadFailed; }
        finally { busy = false; draw(); }
      };
      sourceGrid.append(entry);
    }
  }
  async function chooseWindows() {
    if (busy) return;
    mode = 'window'; sourceError = ''; crop = null; clear(); sourceGrid.hidden = false;
    if (sourcesLoaded) { draw(); return; }
    busy = true; sourceError = labels.loading; draw();
    try {
      const sources = await bridge.sources();
      renderSources(sources); sourcesLoaded = sources.length > 0;
      sourceError = sourcesLoaded ? '' : labels.loadFailed;
    } catch { sourceError = labels.loadFailed; }
    finally { busy = false; draw(); }
  }
  function showMagnifier(e: MouseEvent, p: { x: number; y: number }) {
    const r = bounds();
    if (busy || crop && !drag && (captureMode !== 'still' || cropDrag || annotationDrag || active || pendingText)
      || e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom) { magnifier.hidden = true; return; }
    const x = Math.max(0, Math.min(frame.width - 1, Math.floor(p.x)));
    const y = Math.max(0, Math.min(frame.height - 1, Math.floor(p.y)));
    pixelContext.clearRect(0, 0, 1, 1);
    pixelContext.drawImage(image, x, y, 1, 1, 0, 0, 1, 1);
    const [red, green, blue] = pixelContext.getImageData(0, 0, 1, 1).data;
    const rgb = `rgb(${red}, ${green}, ${blue})`;
    pixelPosition.textContent = `${labels.pixelPosition}: ${x}, ${y}`;
    pixelRgb.textContent = `RGB: ${red}, ${green}, ${blue}`;
    pixelSwatch.style.backgroundColor = rgb;
    magnifier.hidden = false;
    const left = e.clientX + 22 + magnifier.offsetWidth <= innerWidth - 8 ? e.clientX + 22 : e.clientX - magnifier.offsetWidth - 22;
    const top = e.clientY + 22 + magnifier.offsetHeight <= innerHeight - 8 ? e.clientY + 22 : e.clientY - magnifier.offsetHeight - 22;
    magnifier.style.left = `${Math.max(8, Math.min(innerWidth - magnifier.offsetWidth - 8, left))}px`;
    magnifier.style.top = `${Math.max(8, Math.min(innerHeight - magnifier.offsetHeight - 8, top))}px`;
    const ctx = magnifierPreview.getContext('2d')!; ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#111'; ctx.fillRect(0, 0, 180, 180);
    // An odd 45-pixel sample puts the sampled pixel at the center of the crosshair.
    ctx.drawImage(image, x - 22, y - 22, 45, 45, 0, 0, 180, 180);
    ctx.strokeStyle = '#36d5ae'; ctx.beginPath(); ctx.moveTo(90, 0); ctx.lineTo(90, 88); ctx.moveTo(90, 92); ctx.lineTo(90, 180);
    ctx.moveTo(0, 90); ctx.lineTo(88, 90); ctx.moveTo(92, 90); ctx.lineTo(180, 90); ctx.stroke();
    ctx.strokeRect(88.5, 88.5, 3, 3);
  }
  function lineEnd(start: AnnotationPoint, end: AnnotationPoint, horizontalOrVertical: boolean) {
    if (!horizontalOrVertical) return end;
    return Math.abs(end.x - start.x) >= Math.abs(end.y - start.y) ? { x: end.x, y: start.y } : { x: start.x, y: end.y };
  }
  mask.onpointerdown = (e) => {
    if (e.button !== 0 || busy || mode === 'window' && !sourceGrid.hidden) return;
    hideTooltip();
    magnifier.hidden = true;
    // 阻止画布抢焦点，并在切换标注前提交当前编辑。
    e.preventDefault(); finishText(); finishPropertyChange();
    mask.setPointerCapture(e.pointerId);
    const p = point(e);
    const handle = hitHandle(p), hit = hitAnnotation(p), edge = hitCropEdge(p);
    const index = handle !== null ? selectedIndex : hit;
    const existing = index === null ? null : history.values()[index];
    if (crop && edge && handle === null) {
      selectedIndex = null; hover = null;
      cropDrag = { original: { ...crop }, start: p, edge };
      mask.style.cursor = cropCursor(edge);
    } else if (crop && existing && (handle !== null || tool === 'select' || existing.tool === tool)) {
      selectedIndex = index; syncProperties(existing);
      annotationDrag = { index: index!, original: existing, start: p, handle, moved: false };
    } else if (crop && insideCrop(p) && (captureMode === 'record' || !tool || tool === 'select')) {
      selectedIndex = null; hover = null;
      cropDrag = { original: { ...crop }, start: p, edge: null };
      mask.style.cursor = 'move';
    } else if (crop && tool && tool !== 'select') {
      selectedIndex = null;
      const a = clipped(p); const scale = frame.width / bounds().width;
      active = { tool, points: [a], width: Number(width.value) * scale, color: color.value };
      if (tool === 'text') {
        const annotation = { ...active, fontSize: Math.max(8, Math.min(144, Number(fontSize.value) || 14)) * scale };
        active = null; beginText(annotation, null);
      }
    } else if (!crop && mode === 'region' && detecting()) { updateHover(p); press = { point: p, clientX: e.clientX, clientY: e.clientY }; }
    else if (!crop && mode === 'region') { drag = p; crop = rect(p, p); clear(); }
    else selectedIndex = null;
    draw();
  };
  mask.onpointermove = (e) => {
    const p = point(e);
    // A click adopts the highlighted window; moving past the slop starts a free region instead.
    if (press && Math.hypot(e.clientX - press.clientX, e.clientY - press.clientY) > 4) {
      drag = press.point; crop = rect(drag, p); clear();
    }
    if (cropDrag) adjustCrop(p);
    else if (drag) crop = rect(drag, p);
    else if (annotationDrag && crop) {
      const { original, start, handle } = annotationDrag;
      if (Math.hypot(p.x - start.x, p.y - start.y) > 2 * pixelScale()) annotationDrag.moved = true;
      if (annotationDrag.moved) {
        const b = painter.bounds(context, original), next = clipped(p);
        if (handle !== null && (original.tool === 'line' || original.tool === 'arrow')) {
          const end = lineEnd(original.points[handle === 0 ? original.points.length - 1 : 0], next, original.tool === 'line' && e.shiftKey);
          active = { ...original, points: original.points.map((point, index) => index === handle ? end : point) };
        } else if (handle !== null) {
          const opposite = handles(original)[(handle + 2) % 4];
          const target = rect(opposite, next);
          if (target.width >= pixelScale() && target.height >= pixelScale()) active = painter.resize(context, original, target);
        } else {
          // 超长文字按锚点限制；其余图形整体保留在当前选区内。
          const w = Math.min(b.width, crop.width), h = Math.min(b.height, crop.height);
          const dx = Math.max(crop.x - b.x, Math.min(crop.x + crop.width - b.x - w, p.x - start.x));
          const dy = Math.max(crop.y - b.y, Math.min(crop.y + crop.height - b.y - h, p.y - start.y));
          active = { ...original, points: original.points.map(point => ({ x: point.x + dx, y: point.y + dy })) };
        }
      }
    }
    else if (active) {
      const next = clipped(p);
      if (active.tool === 'pen') active.points.push(next);
      else active.points = [active.points[0], lineEnd(active.points[0], next, active.tool === 'line' && e.shiftKey)];
    }
    if (drag || cropDrag || active) draw();
    if (!press && detecting()) updateHover(p);
    if (!drag && !cropDrag && !annotationDrag && !active) {
      const handle = hitHandle(p), hit = hitAnnotation(p), edge = hitCropEdge(p);
      const existing = hit === null ? null : history.values()[hit];
      const moving = existing && (tool === 'select' || existing.tool === tool)
        || insideCrop(p) && (captureMode === 'record' || !tool || tool === 'select');
      mask.style.cursor = handle !== null ? (handle % 2 ? 'nesw-resize' : 'nwse-resize')
        : edge ? cropCursor(edge) : moving ? 'move' : tool === 'text' ? 'text' : 'crosshair';
    }
    showMagnifier(e, p);
  };
  // 每个显示器有独立的选区窗口；跨屏后旧窗口必须撤掉放大框。
  mask.onpointerleave = () => { magnifier.hidden = true; if (hover && !press) { hover = null; draw(); } };
  window.addEventListener('blur', () => { magnifier.hidden = true; hideTooltip(); });
  mask.onpointerup = (e) => {
    if (e.button !== 0) return;
    if (press) {
      press = null;
      if (hover) { const chosen = hover; clear(); crop = { ...chosen }; }
    }
    drag = null; cropDrag = null;
    if (annotationDrag) {
      const current = annotationDrag; annotationDrag = null;
      if (current.moved && active) history.replace(current.index, active);
      active = null;
      if (!current.moved && current.original.tool === 'text') beginText(current.original, current.index);
    } else if (active) { selectedIndex = history.values().length; history.push(active); active = null; }
    if (crop && (crop.width < 1 || crop.height < 1)) crop = null;
    if (crop && !tool) tool = 'select';
    magnifier.hidden = true; draw();
  };
  mask.onpointercancel = () => {
    if (cropDrag) crop = cropDrag.original;
    cropDrag = null; drag = null; press = null; annotationDrag = null; active = null;
    magnifier.hidden = true; draw();
  };
  document.onkeydown = (e) => {
    if (e.target instanceof HTMLInputElement) return;
    if (e.key === 'Escape') {
      if (cropDrag) { crop = cropDrag.original; cropDrag = null; draw(); }
      else if (annotationDrag) { annotationDrag = null; active = null; draw(); }
      else if (selectedIndex !== null) { selectedIndex = null; draw(); }
      else bridge.action('cancel');
    }
    else if (e.key === 'Enter') { e.preventDefault(); void confirm(); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedIndex !== null) { e.preventDefault(); deleteSelected(); }
    else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); stepHistory(e.shiftKey); }
    else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); stepHistory(true); }
  };
  async function chooseDisplay(nextMode: 'screen' | 'region') {
    if (busy) return;
    busy = true;
    try {
      mode = nextMode; sourceError = ''; sourceGrid.hidden = true;
      const restored = await bridge.source(displayFrame.selection.sourceId);
      if (!restored) return;
      frame = restored; await loadImage();
      crop = nextMode === 'screen' ? { x: 0, y: 0, width: frame.width, height: frame.height } : null;
      clear();
    } finally { busy = false; draw(); }
  }
  async function loadImage() {
    image = new Image();
    await new Promise<void>((resolve, reject) => { image.onload = () => resolve(); image.onerror = () => reject(new Error('capture image could not load')); image.src = frame.dataUrl; });
    canvas.width = mask.width = frame.width; canvas.height = mask.height = frame.height;
    // Screens fill their native display; selected windows are fitted without changing the pixels.
    layoutImage();
  }
  function layoutImage() {
    const screenSource = frame.selection.sourceKind === 'screen' && !previewPresentation;
    viewport.classList.toggle('fitted', !screenSource);
    const display = screenSource && frame.selection.displayBounds;
    if (display) {
      // A Windows RDP overlay may be one DIP narrower than its display.
      // Keep frozen desktop pixels aligned with the physical pointer.
      viewport.style.width = `${display.width}px`; viewport.style.height = `${display.height}px`;
      viewport.style.left = '0px'; viewport.style.top = '0px';
      return;
    }
    const ratio = frame.width / frame.height;
    const marginX = desktopSourcePreview ? 0 : 80, marginY = desktopSourcePreview ? 0 : 160;
    const viewWidth = screenSource ? innerWidth : Math.max(1, Math.min(innerWidth - marginX, (innerHeight - marginY) * ratio));
    const viewHeight = screenSource ? innerHeight : viewWidth / ratio;
    viewport.style.width = `${viewWidth}px`; viewport.style.height = `${viewHeight}px`;
    viewport.style.left = `${(innerWidth - viewWidth) / 2}px`; viewport.style.top = `${(innerHeight - viewHeight) / 2}px`;
  }
  await loadImage();
  window.addEventListener('resize', () => { layoutImage(); draw(); });
  magnifier.hidden = true; draw();
}
