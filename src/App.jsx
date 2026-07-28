import { useState, useRef, useEffect, useCallback } from 'react'
import { createWorker } from 'tesseract.js'
import './App.css'

const INTERVAL_MS = 2000
const MAX_SAVED_SELECTIONS = 5
const SELECTION_LIST_KEY = 'screenNumberMonitor.selections'   // [{ name, selection, threshold, maxValue }]
const LAST_USED_KEY      = 'screenNumberMonitor.lastUsed'     // name(string)

function loadSelectionList() {
  try {
    const raw = localStorage.getItem(SELECTION_LIST_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(e =>
        e && typeof e.name === 'string' &&
        e.selection && typeof e.selection.x === 'number' &&
        typeof e.selection.y === 'number' &&
        typeof e.selection.w === 'number' &&
        typeof e.selection.h === 'number'
      )
      .map(e => ({
        name: e.name,
        selection: e.selection,
        // 임계값(최소)과 최대값(초과 시 무시)도 함께 저장 — 없으면 null
        threshold: typeof e.threshold === 'number' ? e.threshold : null,
        maxValue: typeof e.maxValue === 'number' ? e.maxValue : null,
      }))
  } catch { return [] }
}

function persistSelectionList(list) {
  try { localStorage.setItem(SELECTION_LIST_KEY, JSON.stringify(list)) } catch { /* 무시 */ }
}

export default function App() {
  const [thresholdInput, setThresholdInput] = useState('2000')
  const [threshold, setThreshold] = useState(2000)
  const thresholdRef = useRef(2000)

  // 🚫 최대값(이 값을 넘으면 알람을 울리지 않음)
  const [maxValueInput, setMaxValueInput] = useState('')
  const [maxValue, setMaxValue] = useState(null)
  const maxValueRef = useRef(null)

  const videoRef     = useRef(null)
  const canvasRef    = useRef(null)
  const previewRef   = useRef(null)
  const overlayRef   = useRef(null)
  const intervalRef  = useRef(null)
  const runOCRRef    = useRef(null)
  const isDragging   = useRef(false)
  const dragStart    = useRef({ x: 0, y: 0 })
  const selectionRef = useRef(null)
  const notifSentRef = useRef(false)

  // OCR workers — PSM 순서대로 시도
  const workersRef = useRef([])
  const workerReady = useRef(false)

  const [isCapturing,  setIsCapturing]  = useState(false)
  const [isMonitoring, setIsMonitoring] = useState(false)
  const [pendingAutoStart, setPendingAutoStart] = useState(false) // 캡처 직후 자동 모니터링 대기 중(버튼 깜빡임 방지용)
  const [selection,    setSelection]    = useState(null)
  const [ocrResult,    setOcrResult]    = useState(null)
  const [alarmActive,  setAlarmActive]  = useState(false)
  const [ocrReady,     setOcrReady]     = useState(false)
  const [videoAspect,  setVideoAspect]  = useState(null)
  const [log,          setLog]          = useState([])

  // 저장된 좌표 목록 (이름 붙여서 최대 5개)
  const [savedSelections, setSavedSelections] = useState([])
  const [saveNameInput,   setSaveNameInput]   = useState('')
  const [showSavedList,   setShowSavedList]   = useState(false)

  const addLog = useCallback((msg) => {
    const time = new Date().toLocaleTimeString('ko-KR')
    setLog(prev => [`[${time}] ${msg}`, ...prev].slice(0, 60))
  }, [])

  useEffect(() => { selectionRef.current = selection }, [selection])

  // 앱 시작 시 저장된 좌표 목록 불러오기
  useEffect(() => {
    setSavedSelections(loadSelectionList())
  }, [])

  // ── OCR worker 초기화 (PSM 7, 6, 11, 13 순서로 시도) ────────
  useEffect(() => {
    let cancelled = false
    const init = async () => {
      addLog('⏳ OCR 초기화 중...')
      try {
        const psms = ['7', '6', '11', '13']
        const ws = await Promise.all(psms.map(() => createWorker('eng', 1, {})))
        await Promise.all(ws.map((w, i) => w.setParameters({
          tessedit_char_whitelist: '0123456789,.',
          tessedit_pageseg_mode: psms[i],
        })))
        if (cancelled) { ws.forEach(w => w.terminate()); return }
        workersRef.current = ws
        workerReady.current = true
        setOcrReady(true)
        addLog('✅ OCR 준비 완료')
      } catch (e) {
        addLog('❌ 초기화 실패: ' + e.message)
      }
    }
    init()
    return () => {
      cancelled = true
      workersRef.current.forEach(w => w.terminate())
    }
  }, [addLog])

  // ── 알림 권한 ────────────────────────────────────────────────
  useEffect(() => {
    if (Notification.permission === 'default') Notification.requestPermission()
  }, [])

  // ── 알람 ─────────────────────────────────────────────────────
  const sendNotification = useCallback((num) => {
    if (notifSentRef.current) return
    notifSentRef.current = true
    setAlarmActive(true)
    if (Notification.permission === 'granted') {
      new Notification('⚠️ 임계값 초과', {
        body: `${num.toLocaleString()}이(가) 되었습니다! (설정값: ${thresholdRef.current.toLocaleString()} 이상)`,
        icon: '/favicon.svg',
        requireInteraction: true,
      })
    }
  }, [])

  const resetNotification = useCallback(() => {
    notifSentRef.current = false
    setAlarmActive(false)
  }, [])

  // ── 임계값 (최소값) ──────────────────────────────────────────
  const applyThreshold = useCallback(() => {
    const val = parseFloat(thresholdInput.replace(/,/g, ''))
    if (isNaN(val) || val < 0) return
    setThreshold(val)
    thresholdRef.current = val
    addLog(`🎯 임계값: ${val.toLocaleString()} 이상`)
  }, [thresholdInput, addLog])

  // ── 최대값 (이 값을 초과하면 알람 무시) ──────────────────────
  const applyMaxValue = useCallback(() => {
    const raw = maxValueInput.trim()
    if (raw === '') {
      setMaxValue(null)
      maxValueRef.current = null
      addLog('🚫 최대값 제한 해제')
      return
    }
    const val = parseFloat(raw.replace(/,/g, ''))
    if (isNaN(val) || val < 0) return
    setMaxValue(val)
    maxValueRef.current = val
    addLog(`🚫 최대값: ${val.toLocaleString()} 초과 시 알람 무시`)
  }, [maxValueInput, addLog])

  // ── 저장된 좌표(이름 붙여서, 최대 5개) 관리 ───────────────────
  const saveCurrentSelection = useCallback(() => {
    const name = saveNameInput.trim()
    if (!name) { addLog('⚠️ 저장할 이름을 입력하세요'); return }
    const sel = selectionRef.current
    if (!sel || sel.w < 0.005 || sel.h < 0.005) {
      addLog('⚠️ 저장할 영역이 없습니다 — 먼저 영역을 선택하세요')
      return
    }
    const entry = {
      name,
      selection: sel,
      threshold: thresholdRef.current,   // 현재 임계값(최소)도 함께 저장
      maxValue: maxValueRef.current,     // 현재 최대값(초과 시 무시)도 함께 저장
    }
    const list = loadSelectionList()
    const idx = list.findIndex(e => e.name === name)
    if (idx >= 0) {
      list[idx] = entry
    } else {
      if (list.length >= MAX_SAVED_SELECTIONS) {
        addLog(`⚠️ 최대 ${MAX_SAVED_SELECTIONS}개까지만 저장할 수 있습니다 — 먼저 하나를 삭제하세요`)
        return
      }
      list.push(entry)
    }
    persistSelectionList(list)
    setSavedSelections(list)
    try { localStorage.setItem(LAST_USED_KEY, name) } catch { /* 무시 */ }
    setSaveNameInput('')
    addLog(`💾 "${name}" 저장 완료 — 좌표/임계값/최대값 (${list.length}/${MAX_SAVED_SELECTIONS})`)
  }, [saveNameInput, addLog])

  const deleteSavedSelection = useCallback((name) => {
    const list = loadSelectionList().filter(e => e.name !== name)
    persistSelectionList(list)
    setSavedSelections(list)
    try {
      if (localStorage.getItem(LAST_USED_KEY) === name) localStorage.removeItem(LAST_USED_KEY)
    } catch { /* 무시 */ }
    addLog(`🗑️ "${name}" 좌표 삭제`)
  }, [addLog])

  // beginMonitoring 은 아래에서 정의됨 — ref로 순환 의존 없이 참조
  const beginMonitoringRef = useRef(() => {})

  const applySavedSelection = useCallback((name, { autoMonitor = false } = {}) => {
    const entry = loadSelectionList().find(e => e.name === name)
    if (!entry) { addLog('⚠️ 저장된 좌표를 찾을 수 없습니다'); return }

    // 좌표 적용
    setSelection(entry.selection)
    selectionRef.current = entry.selection

    // 저장되어 있던 임계값(최소) 적용
    if (typeof entry.threshold === 'number') {
      setThreshold(entry.threshold)
      thresholdRef.current = entry.threshold
      setThresholdInput(String(entry.threshold))
    }

    // 저장되어 있던 최대값(초과 시 무시) 적용 — null이면 제한 없음으로 복원
    setMaxValue(entry.maxValue)
    maxValueRef.current = entry.maxValue
    setMaxValueInput(entry.maxValue !== null && entry.maxValue !== undefined ? String(entry.maxValue) : '')

    try { localStorage.setItem(LAST_USED_KEY, name) } catch { /* 무시 */ }
    addLog(`📌 "${name}" 불러옴 — 좌표/임계값${entry.threshold !== null ? `(${entry.threshold.toLocaleString()})` : ''}/최대값${entry.maxValue !== null && entry.maxValue !== undefined ? `(${entry.maxValue.toLocaleString()})` : '(제한없음)'}`)
    setShowSavedList(false)
    if (autoMonitor && workerReady.current) {
      beginMonitoringRef.current?.()
    }
  }, [addLog])

  // ── 이미지 전처리: 단순 4배 업스케일 ────────────────────────
  // Tesseract는 글자 높이 30px 이상에서 인식률이 급상승함
  const upscale = (src, scale = 4) => {
    const dst = document.createElement('canvas')
    dst.width  = src.width  * scale
    dst.height = src.height * scale
    const ctx = dst.getContext('2d')
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(src, 0, 0, dst.width, dst.height)
    return dst
  }

  // ── 숫자 파싱 ────────────────────────────────────────────────
  const parseNumbers = (text) => {
    const m = text.match(/\d[\d,]*\.?\d*/g) || []
    return m.map(n => parseFloat(n.replace(/,/g, ''))).filter(n => isFinite(n))
  }

  // ── OCR 실행 ─────────────────────────────────────────────────
  const runOCR = useCallback(async () => {
    const video  = videoRef.current
    const canvas = canvasRef.current
    const sel    = selectionRef.current
    const ws     = workersRef.current

    if (!video || !canvas || !sel || ws.length === 0) return
    if (!workerReady.current) return

    const vw = video.videoWidth, vh = video.videoHeight
    if (!vw || !vh) return

    const sw = Math.round(sel.w * vw)
    const sh = Math.round(sel.h * vh)
    if (sw < 4 || sh < 4) return

    canvas.width  = sw
    canvas.height = sh
    canvas.getContext('2d', { willReadFrequently: true })
      .drawImage(video, Math.round(sel.x * vw), Math.round(sel.y * vh), sw, sh, 0, 0, sw, sh)

    // 4배 업스케일만 — 가장 단순하고 효과적
    const img = upscale(canvas)

    // 미리보기 업데이트
    if (previewRef.current) {
      previewRef.current.width  = img.width
      previewRef.current.height = img.height
      previewRef.current.getContext('2d').drawImage(img, 0, 0)
    }

    // 각 worker를 순서대로 시도 — 숫자가 나오면 즉시 사용
    let maxNum = null
    let bestText = ''
    for (const w of ws) {
      try {
        const { data } = await w.recognize(img)
        const text = data.text.trim()
        console.log(`[OCR PSM] "${text}"`)
        const nums = parseNumbers(text)
        if (nums.length > 0) {
          const candidate = Math.max(...nums)
          if (maxNum === null || candidate > maxNum) {
            maxNum = candidate
            bestText = text
          }
        }
      } catch { /* 이 PSM 실패 시 다음으로 */ }
    }

    // 최소 임계값 이상 & (최대값이 설정되어 있다면) 최대값 이하일 때만 알람
    const withinUpperBound = maxNum === null
      || maxValueRef.current === null
      || maxNum <= maxValueRef.current
    const triggered = maxNum !== null && maxNum >= thresholdRef.current && withinUpperBound

    setOcrResult({ text: bestText, number: maxNum, triggered })

    if (triggered) {
      addLog(`🚨 알람! ${maxNum.toLocaleString()} ≥ ${thresholdRef.current.toLocaleString()}`)
      sendNotification(maxNum)
    } else {
      resetNotification()
      if (maxNum !== null && maxValueRef.current !== null && maxNum > maxValueRef.current) {
        addLog(`🙈 ${maxNum.toLocaleString()}은(는) 최대값(${maxValueRef.current.toLocaleString()}) 초과 — 알람 무시`)
      } else {
        addLog(maxNum !== null
          ? `🔢 감지: ${maxNum.toLocaleString()}`
          : `🔍 숫자 미감지 — "${bestText.slice(0, 30)}"`)
      }
    }
  }, [addLog, sendNotification, resetNotification])

  useEffect(() => { runOCRRef.current = runOCR }, [runOCR])

  // ── 모니터링 시작/중지 ───────────────────────────────────────
  // 실제 인터벌을 거는 핵심 로직 (가드 없이) — 버튼 클릭과 자동 시작 양쪽에서 재사용
  const beginMonitoring = useCallback(() => {
    if (intervalRef.current) return // 이미 모니터링 중
    setIsMonitoring(true)
    addLog('🔍 모니터링 시작')
    runOCRRef.current?.() // 첫 실행은 즉시
    intervalRef.current = setInterval(() => runOCRRef.current?.(), INTERVAL_MS)
  }, [addLog])

  useEffect(() => { beginMonitoringRef.current = beginMonitoring }, [beginMonitoring])

  const startMonitoring = () => {
    if (!selectionRef.current?.w) { addLog('⚠️ 영역을 먼저 선택하세요'); return }
    if (!workerReady.current)     { addLog('⚠️ OCR 초기화 중...'); return }
    beginMonitoring()
  }

  const stopMonitoring = useCallback(() => {
    clearInterval(intervalRef.current); intervalRef.current = null
    resetNotification(); setIsMonitoring(false)
    addLog('⏸️ 모니터링 중지')
  }, [resetNotification, addLog])

  // ── 화면 캡처 ────────────────────────────────────────────────
  // 저장된 좌표(마지막으로 사용한 것)가 있으면 캡처 시작과 동시에 모니터링도 자동 시작
  const startCapture = async () => {
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 10 }, cursor: 'always' },
        audio: false,
      })
      const vid = videoRef.current
      vid.srcObject = stream
      await vid.play()
      const setAspect = () => vid.videoWidth && setVideoAspect(vid.videoWidth / vid.videoHeight)
      vid.addEventListener('loadedmetadata', setAspect)
      if (vid.videoWidth) setAspect()
      stream.getVideoTracks()[0].addEventListener('ended', () => stopCapture())
      setIsCapturing(true)
      setOcrResult(null)

      const lastUsedName = (() => { try { return localStorage.getItem(LAST_USED_KEY) } catch { return null } })()
      const list = loadSelectionList()
      const entry = lastUsedName && list.find(e => e.name === lastUsedName)

      if (entry) {
        setSelection(entry.selection)
        selectionRef.current = entry.selection

        if (typeof entry.threshold === 'number') {
          setThreshold(entry.threshold)
          thresholdRef.current = entry.threshold
          setThresholdInput(String(entry.threshold))
        }
        setMaxValue(entry.maxValue)
        maxValueRef.current = entry.maxValue
        setMaxValueInput(entry.maxValue !== null && entry.maxValue !== undefined ? String(entry.maxValue) : '')

        addLog(`📷 캡처 시작 — "${entry.name}" 좌표/임계값/최대값으로 모니터링 동시 시작`)
        // 비디오 첫 프레임이 준비될 시간을 살짝 준 뒤 모니터링 시작
        // (그 사이 "모니터링 시작" 버튼이 잠깐 나타났다 사라지지 않도록 대기 플래그를 켬)
        setPendingAutoStart(true)
        setTimeout(() => {
          beginMonitoring()
          setPendingAutoStart(false)
        }, 300)
      } else {
        setSelection(null)
        addLog('📷 캡처 시작')
      }
    } catch (e) { addLog('❌ 캡처 실패: ' + e.message) }
  }

  const stopCapture = useCallback(() => {
    clearInterval(intervalRef.current); intervalRef.current = null
    resetNotification()
    setIsMonitoring(false)
    setPendingAutoStart(false)
    videoRef.current?.srcObject?.getTracks().forEach(t => t.stop())
    if (videoRef.current) videoRef.current.srcObject = null
    setIsCapturing(false); setSelection(null); setOcrResult(null); setVideoAspect(null)
    addLog('⏹️ 캡처 종료')
  }, [resetNotification, addLog])

  // ── 드래그 영역 선택 ─────────────────────────────────────────
  const getRelPos = (e, el) => {
    const r = el.getBoundingClientRect()
    return {
      x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
      y: Math.max(0, Math.min(1, (e.clientY - r.top)  / r.height)),
    }
  }

  const onMouseDown = (e) => {
    if (!isCapturing) return
    e.preventDefault()
    isDragging.current = true
    const pos = getRelPos(e, overlayRef.current)
    dragStart.current = pos
    setSelection({ x: pos.x, y: pos.y, w: 0, h: 0 })
  }

  const onMouseMove = (e) => {
    if (!isDragging.current) return
    const pos = getRelPos(e, overlayRef.current)
    setSelection({
      x: Math.min(dragStart.current.x, pos.x),
      y: Math.min(dragStart.current.y, pos.y),
      w: Math.abs(pos.x - dragStart.current.x),
      h: Math.abs(pos.y - dragStart.current.y),
    })
  }

  const onMouseUp = () => { isDragging.current = false }

  const selStyle = selection ? {
    left: `${selection.x * 100}%`, top:    `${selection.y * 100}%`,
    width:`${selection.w * 100}%`, height: `${selection.h * 100}%`,
  } : null

  // ── 렌더 ─────────────────────────────────────────────────────
  return (
    <div className="app-wrap">
      <h1 className="title">🖥️ 화면 숫자 감시기</h1>

      {/* 임계값 설정 (최소값) */}
      <div className="setting-row">
        <label className="setting-label">🎯 알람 임계값 (최소)</label>
        <div className="setting-input-group">
          <input
            type="number"
            className="setting-input"
            value={thresholdInput}
            onChange={e => setThresholdInput(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && applyThreshold()}
            placeholder="예: 2000"
            min="0"
          />
          <button className="btn btn-apply" onClick={applyThreshold}>적용</button>
        </div>
        <span className="setting-current">현재: <strong>{threshold.toLocaleString()}</strong> 이상일 때 알람</span>
      </div>

      {/* 최대값 설정 — 이 값을 초과하면 알람을 울리지 않음 */}
      <div className="setting-row">
        <label className="setting-label">🚫 알람 최대값 (초과 시 무시)</label>
        <div className="setting-input-group">
          <input
            type="number"
            className="setting-input"
            value={maxValueInput}
            onChange={e => setMaxValueInput(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && applyMaxValue()}
            placeholder="예: 100000 (비워두면 제한 없음)"
            min="0"
          />
          <button className="btn btn-apply" onClick={applyMaxValue}>적용</button>
        </div>
        <span className="setting-current">
          현재: <strong>{maxValue !== null ? maxValue.toLocaleString() : '제한 없음'}</strong>
          {maxValue !== null ? ' 초과 시 알람 무시' : ''}
        </span>
      </div>

      {/* 저장된 좌표(이름 붙여서, 최대 5개) */}
      <div className="setting-row">
        <label className="setting-label">📍 저장된 좌표 ({savedSelections.length}/{MAX_SAVED_SELECTIONS})</label>
        <div className="setting-input-group">
          <input
            type="text"
            className="setting-input"
            value={saveNameInput}
            onChange={e => setSaveNameInput(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && saveCurrentSelection()}
            placeholder="예: 재고 수량"
            disabled={!isCapturing || !selection || selection.w < 0.005}
          />
          <button
            className="btn btn-apply"
            onClick={saveCurrentSelection}
            disabled={!isCapturing || !selection || selection.w < 0.005}
          >
            💾 좌표 저장
          </button>
          <button
            className="btn btn-apply"
            onClick={() => setShowSavedList(s => !s)}
            disabled={savedSelections.length === 0}
          >
            📂 불러오기
          </button>
        </div>

        {showSavedList && (
          <ul className="saved-list">
            {savedSelections.length === 0 && <li className="empty">저장된 좌표가 없습니다</li>}
            {savedSelections.map(entry => (
              <li key={entry.name} className="saved-list-item">
                <span className="saved-list-name">
                  {entry.name}
                  <em className="saved-list-meta">
                    {' '}(최소 {entry.threshold !== null ? entry.threshold.toLocaleString() : '-'} / 최대 {entry.maxValue !== null && entry.maxValue !== undefined ? entry.maxValue.toLocaleString() : '제한없음'})
                  </em>
                </span>
                <div className="saved-list-actions">
                  <button
                    className="btn btn-apply btn-sm"
                    onClick={() => applySavedSelection(entry.name, { autoMonitor: isCapturing })}
                  >
                    불러오기
                  </button>
                  <button
                    className="btn btn-danger btn-sm"
                    onClick={() => deleteSavedSelection(entry.name)}
                  >
                    삭제
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <span className="setting-current">
          💡 저장 시 좌표뿐 아니라 현재 임계값(최소)과 최대값(초과 시 무시)도 함께 저장돼요.
          캡처 중 불러오면 모니터링이 자동으로 함께 시작되고, 다음 캡처 시작 시에도 마지막으로 사용한 값이 자동 적용됩니다.
        </span>
      </div>

      {/* 컨트롤 버튼 */}
      <div className="controls">
        {!isCapturing ? (
          <button className="btn btn-primary" onClick={startCapture} disabled={!ocrReady}>
            📷 화면 캡처 시작{!ocrReady && ' (초기화 중…)'}
          </button>
        ) : (
          <button className="btn btn-danger" onClick={stopCapture}>⏹️ 캡처 종료</button>
        )}
        {isCapturing && !isMonitoring && !pendingAutoStart && (
          <button className="btn btn-start" onClick={startMonitoring}
            disabled={!selection || selection.w < 0.005}>
            🔍 모니터링 시작
          </button>
        )}
        {isMonitoring && (
          <button className="btn btn-stop" onClick={stopMonitoring}>⏸️ 모니터링 중지</button>
        )}
        {alarmActive && (
          <button className="btn btn-alarm" onClick={resetNotification}>🔕 알림 초기화</button>
        )}
      </div>

      {isCapturing && (
        <p className="hint">
          {!selection || selection.w < 0.005
            ? '👆 드래그해서 감시할 영역을 선택하세요 (또는 위에서 저장된 좌표를 불러오세요)'
            : isMonitoring
              ? '✅ 모니터링 중입니다'
              : '✅ 영역 선택됨 — 모니터링 시작을 누르거나 이름을 붙여 저장해두세요'}
        </p>
      )}

      {/* 비디오 + 오버레이 */}
      <div
        className={`video-container${!isCapturing ? ' no-stream' : ''}`}
        ref={overlayRef}
        style={videoAspect ? { aspectRatio: videoAspect } : undefined}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onMouseUp={onMouseUp}
      >
        <video ref={videoRef} className="preview-video" muted playsInline />
        {selStyle && <div className="selection-box" style={selStyle} />}
        {alarmActive && <div className="alarm-overlay">🚨 ALARM</div>}
        {!isCapturing && (
          <div className="placeholder-msg">
            {ocrReady ? '📷 화면 캡처 시작 버튼을 눌러주세요' : '⏳ OCR 초기화 중...'}
          </div>
        )}
      </div>

      <canvas ref={canvasRef} style={{ display: 'none' }} />

      {/* OCR 미리보기 (모니터링 중에만 표시) */}
      {isMonitoring && (
        <div className="preview-wrap">
          <p className="preview-label">🔬 OCR 미리보기 (실제 인식 이미지)</p>
          <canvas ref={previewRef} className="preview-canvas" />
        </div>
      )}

      {/* OCR 결과 */}
      {ocrResult && (
        <div className={`result-card ${ocrResult.triggered ? 'triggered' : ''}`}>
          <div className="result-number">
            감지된 최대값: <span>{ocrResult.number?.toLocaleString() ?? '—'}</span>
            {ocrResult.triggered
              ? <em className="badge badge-alarm">⚠️ 임계 초과</em>
              : <em className="badge badge-ok">✅ 정상</em>}
          </div>
          <div className="result-text">원문: {ocrResult.text || '(없음)'}</div>
        </div>
      )}

      {/* 로그 */}
      <div className="log-box">
        <h3>📋 로그</h3>
        <ul>
          {log.map((l, i) => <li key={i}>{l}</li>)}
          {log.length === 0 && <li className="empty">로그가 없습니다</li>}
        </ul>
      </div>
    </div>
  )
}