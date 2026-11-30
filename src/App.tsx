import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Books,
  Shuffle,
  BookmarkSimple,
  Medal,
  GearSix,
  SpeakerHigh,
  SpeakerSlash,
  ArrowsClockwise,
  Keyboard,
  YoutubeLogo,
  GlobeHemisphereWest,
  SpinnerGap,
  Table,
} from '@phosphor-icons/react';
import type {
  ActiveChallenge,
  CaseDossier,
  CourtShout,
  Language,
  SessionResult,
  UserProfile,
  UserSettings,
  VocabHint,
  WpmSample,
} from './types/game';
import { BUILT_IN_CASES, OFFLINE_RANDOM_GEMS } from './data/builtInCases';
import {
  isWrongKeyboardLayout,
  mapPhysicalKeyToChar,
} from './data/keyboardLayouts';
import { lookupOfflineWord } from './data/dictionary';
import { audioEngine } from './engine/audioEngine';
import { voiceEngine } from './engine/voiceEngine';
import {
  buildTargetedWeakKeyDrill,
  computeSpeedMetrics,
  computeVerdictGrade,
  sanitizeTextForLanguage,
} from './engine/typingEngine';
import { loadRandomWikipediaCase } from './engine/contentLoaders';
import { stopSpeaking } from './engine/translationService';
import { readChallengeFromUrl } from './engine/challengeService';
import { isValidSheetUrl, submitScoreToGoogleSheet } from './engine/sheetsService';
import {
  deleteCustomStageFromProfile,
  getRankForXp,
  loadProfile,
  loadSettings,
  recordSessionToProfile,
  saveCustomStageToProfile,
  saveProfile,
  saveSettings,
  upsertVocabInProfile,
} from './engine/storage';
import { AmbientCanvas, type AmbientCanvasHandle } from './components/AmbientCanvas';
import { CourtShoutOverlay } from './components/CourtShoutOverlay';
import { CourtroomStage } from './components/CourtroomStage';
import { TranscriptPaper } from './components/TranscriptPaper';
import { VirtualKeyboard } from './components/VirtualKeyboard';
import { SourcePickerModal, type SourceTabId } from './components/SourcePickerModal';
import { VerdictModal } from './components/VerdictModal';
import { VocabNotebookModal } from './components/VocabNotebookModal';
import { ProfileStatsModal } from './components/ProfileStatsModal';
import { SettingsModal } from './components/SettingsPopover';

import courtroomBg from './assets/courtroom-bg.jpg';
import sealImg from './assets/court-seal.jpg';

const DEFAULT_THAI_CASE =
  BUILT_IN_CASES.find((c) => c.id === 'case-th-gala-diamond') ||
  BUILT_IN_CASES.find((c) => c.language === 'th') ||
  BUILT_IN_CASES[0];

function normalizeDossier(raw: CaseDossier): CaseDossier {
  return {
    ...raw,
    lines: raw.lines
      .map((l) => ({
        ...l,
        text: sanitizeTextForLanguage(l.text, raw.language),
      }))
      .filter((l) => l.text.length > 0),
  };
}

export function App() {
  const [profile, setProfile] = useState<UserProfile>(() => loadProfile());
  const [settings, setSettings] = useState<UserSettings>(() => loadSettings());

  // Default to Thai courtroom dossier on initial load (Item #4)
  const [dossier, setDossier] = useState<CaseDossier>(() =>
    normalizeDossier(DEFAULT_THAI_CASE)
  );
  const [activeChallenge, setActiveChallenge] = useState<ActiveChallenge | null>(null);

  // Typing session live state
  const [currentLineIdx, setCurrentLineIdx] = useState(0);
  const [typedChars, setTypedChars] = useState<string[]>([]);
  const charIndex = typedChars.length;
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [correctChars, setCorrectChars] = useState(0);
  const [totalAttempts, setTotalAttempts] = useState(0);
  const [errorCount, setErrorCount] = useState(0);
  const [combo, setCombo] = useState(0);
  const [maxCombo, setMaxCombo] = useState(0);
  const [patience, setPatience] = useState(100);
  const [errorFlash, setErrorFlash] = useState(false);
  const [gavelShake, setGavelShake] = useState(false);
  const [wrongLayoutWarning, setWrongLayoutWarning] = useState(false);
  const [lastPressedCode, setLastPressedCode] = useState<string | null>(null);
  const [lastHitState, setLastHitState] = useState<'idle' | 'hit' | 'miss'>('idle');
  const [shiftHeld, setShiftHeld] = useState(false);
  const [peekActive, setPeekActive] = useState(false);

  // Character voice playback state (Word-by-Word + Sentence mode)
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [timingsReady, setTimingsReady] = useState(false);
  const pendingVoiceUnlockRef = useRef(false);
  const lastSpokenWordKeyRef = useRef<string>('');
  const suppressWordVoiceRef = useRef(false);

  // Locked visual-row seam spaces (Item #6) — reactive version ensures VirtualKeyboard stays in sync on resize/font load
  const seamSpacesRef = useRef<Set<number>>(new Set());
  const [seamVersion, setSeamVersion] = useState(0);
  const justCrossedSeamAtRef = useRef<number>(0);

  // Google Sheets sync feedback (Item #2)
  const [sheetSyncStatus, setSheetSyncStatus] = useState<'idle' | 'syncing' | 'synced' | 'error'>(
    'idle'
  );

  // Analytics refs for current session (kept in refs so the 250ms WPM clock never resets mid-keystroke!)
  const sessionKeyStatsRef = useRef<Record<string, { hits: number; misses: number }>>({});
  const wpmHistoryRef = useRef<WpmSample[]>([]);
  const lastSampleSecRef = useRef(0);
  const correctCharsRef = useRef(0);
  const totalAttemptsRef = useRef(0);
  const canvasRef = useRef<AmbientCanvasHandle | null>(null);

  correctCharsRef.current = correctChars;
  totalAttemptsRef.current = totalAttempts;

  // Overlays & Modals
  const [shout, setShout] = useState<CourtShout | null>(null);
  const [verdictResult, setVerdictResult] = useState<SessionResult | null>(null);
  const [sourceModalOpen, setSourceModalOpen] = useState(false);
  const [sourceModalTab, setSourceModalTab] = useState<SourceTabId>('cases');
  const [vocabModalOpen, setVocabModalOpen] = useState(false);
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [profileModalTab, setProfileModalTab] = useState<'career' | 'sheets'>('career');
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [quickRandomLoading, setQuickRandomLoading] = useState(false);

  const anyModalOpen =
    sourceModalOpen || vocabModalOpen || profileModalOpen || settingsModalOpen || Boolean(verdictResult);

  const currentLine = dossier.lines[currentLineIdx];
  const currentChars = useMemo(
    () => (currentLine ? Array.from(currentLine.text) : []),
    [currentLine]
  );

  // Compute effective next typable char (skipping any locked-row seam space)
  const effectiveNextCharIndex = useMemo(() => {
    void seamVersion;
    let idx = charIndex;
    while (idx < currentChars.length && seamSpacesRef.current.has(idx)) {
      idx += 1;
    }
    return idx;
  }, [charIndex, currentChars, seamVersion]);

  const nextChar = currentChars[effectiveNextCharIndex] ?? '';

  const totalDossierChars = useMemo(
    () => dossier.lines.reduce((acc, l) => acc + Array.from(l.text).length, 0),
    [dossier]
  );

  const completedCharsBeforeLine = useMemo(() => {
    let sum = 0;
    for (let i = 0; i < currentLineIdx; i++) {
      sum += Array.from(dossier.lines[i]?.text || '').length;
    }
    return sum;
  }, [dossier, currentLineIdx]);

  const progressPct =
    totalDossierChars > 0
      ? Math.round(((completedCharsBeforeLine + charIndex) / totalDossierChars) * 100)
      : 0;

  const triggerShout = useCallback(
    (label: string, sublabel: string, variant: CourtShout['variant'] = 'gold') => {
      setShout({ id: Date.now() + Math.random(), label, sublabel, variant });
    },
    []
  );

  useEffect(() => {
    if (!shout) return;
    const t = setTimeout(() => setShout(null), 1500);
    return () => clearTimeout(t);
  }, [shout]);

  const updateSettings = useCallback((patch: Partial<UserSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  const updateProfile = useCallback((patch: Partial<UserProfile>) => {
    setProfile((prev) => {
      const next = { ...prev, ...patch };
      saveProfile(next);
      return next;
    });
  }, []);

  // Load word-by-word neural timing manifest once on startup
  useEffect(() => {
    voiceEngine.loadTimings().then(() => setTimingsReady(true));
  }, []);

  // Preload current + next line's neural MP3 buffers for 0ms phrase playback (including YouTube caption dictation!)
  useEffect(() => {
    if (!currentLine) return;
    voiceEngine.preloadLineBuffer(currentLine.id);
    const upcoming = dossier.lines[currentLineIdx + 1];
    if (upcoming) {
      voiceEngine.preloadLineBuffer(upcoming.id);
    }
  }, [currentLine, currentLineIdx, dossier.lines]);

  const spokenWords = useMemo(() => {
    if (!currentLine) return [];
    void timingsReady;
    return voiceEngine.getWordSegments(currentLine.id, currentLine.text, dossier.language);
  }, [currentLine, dossier.language, timingsReady]);

  // Active word to read aloud (first word whose cpEnd > charIndex -> automatically advances the moment a word is finished!)
  const activeWord = useMemo(() => {
    if (spokenWords.length === 0) return null;
    return spokenWords.find((w) => w.cpEnd > charIndex) || null;
  }, [spokenWords, charIndex]);

  // Character-matched voice playback helper (supports Word-by-Word OR Full Sentence mode)
  const playCurrentLineVoice = useCallback(
    (forceSentence = false) => {
      if (!currentLine) return;
      setAutoplayBlocked(false);
      pendingVoiceUnlockRef.current = false;

      if (!forceSentence && settings.voiceMode === 'word' && activeWord) {
        lastSpokenWordKeyRef.current = `${dossier.id}:${currentLineIdx}:${activeWord.cpStart}`;
        voiceEngine.playWord({
          lineId: currentLine.id,
          text: currentLine.text,
          word: activeWord,
          lang: dossier.language,
          speaker: currentLine.speaker || 'witness',
          rate: settings.voiceRate || 1.0,
          volume: Math.max(0.25, settings.volume),
          onStart: () => {
            setIsSpeaking(true);
            setAutoplayBlocked(false);
          },
          onEnd: () => setIsSpeaking(false),
          onAutoplayBlocked: () => {
            setAutoplayBlocked(true);
            pendingVoiceUnlockRef.current = true;
          },
        });
        return;
      }

      voiceEngine.playLine({
        lineId: currentLine.id,
        text: currentLine.text,
        lang: dossier.language,
        speaker: currentLine.speaker || 'witness',
        rate: settings.voiceRate || 1.0,
        volume: Math.max(0.25, settings.volume),
        onStart: () => {
          setIsSpeaking(true);
          setAutoplayBlocked(false);
        },
        onEnd: () => setIsSpeaking(false),
        onAutoplayBlocked: () => {
          setAutoplayBlocked(true);
          pendingVoiceUnlockRef.current = true;
        },
      });
    },
    [
      currentLine,
      currentLineIdx,
      dossier.id,
      dossier.language,
      settings.voiceMode,
      settings.voiceRate,
      settings.volume,
      activeWord,
    ]
  );

  const stopCurrentVoice = useCallback(() => {
    voiceEngine.stop();
    stopSpeaking();
    setIsSpeaking(false);
    pendingVoiceUnlockRef.current = false;
  }, []);

  // Stop character voice cleanly whenever any modal opens so it doesn't talk over dialogs
  useEffect(() => {
    if (anyModalOpen) {
      stopCurrentVoice();
    }
  }, [anyModalOpen, stopCurrentVoice]);

  // Auto-play Natural Clause/Phrase Voice (works on ALL stages including YouTube captions & Wikipedia!)
  useEffect(() => {
    if (!timingsReady || !settings.autoVoiceEnabled || !currentLine || anyModalOpen) {
      return;
    }

    if (settings.voiceMode === 'word') {
      if (!activeWord) return;
      const wordKey = `${dossier.id}:${currentLineIdx}:${activeWord.cpStart}`;
      if (suppressWordVoiceRef.current) {
        suppressWordVoiceRef.current = false;
        lastSpokenWordKeyRef.current = wordKey;
        return;
      }
      if (lastSpokenWordKeyRef.current === wordKey) return;
      lastSpokenWordKeyRef.current = wordKey;

      const delay = charIndex === 0 ? 120 : 10;
      const timer = setTimeout(() => {
        voiceEngine.playWord({
          lineId: currentLine.id,
          text: currentLine.text,
          word: activeWord,
          lang: dossier.language,
          speaker: currentLine.speaker || 'witness',
          rate: settings.voiceRate || 1.0,
          volume: Math.max(0.25, settings.volume),
          onStart: () => {
            setIsSpeaking(true);
            setAutoplayBlocked(false);
          },
          onEnd: () => setIsSpeaking(false),
          onAutoplayBlocked: () => {
            setAutoplayBlocked(true);
            pendingVoiceUnlockRef.current = true;
          },
        });
      }, delay);
      return () => clearTimeout(timer);
    }

    // Sentence mode: speak full sentence once per line
    const lineKey = `sentence:${dossier.id}:${currentLineIdx}`;
    if (lastSpokenWordKeyRef.current === lineKey) return;
    lastSpokenWordKeyRef.current = lineKey;
    const timer = setTimeout(() => {
      playCurrentLineVoice(true);
    }, 180);
    return () => clearTimeout(timer);
  }, [
    timingsReady,
    settings.autoVoiceEnabled,
    settings.voiceMode,
    settings.voiceRate,
    settings.volume,
    dossier.id,
    dossier.language,
    dossier.youtubeId,
    currentLineIdx,
    currentLine,
    activeWord,
    charIndex,
    anyModalOpen,
    playCurrentLineVoice,
  ]);

  // Decode shared ?challenge=... (and optional ?sheet=...) on initial page load (Item #3)
  useEffect(() => {
    let active = true;
    readChallengeFromUrl().then((decoded) => {
      if (!active || !decoded) return;
      lastSpokenWordKeyRef.current = '';
      suppressWordVoiceRef.current = false;
      setDossier(normalizeDossier(decoded.dossier));
      setActiveChallenge(decoded.challenge);
      setCurrentLineIdx(0);
      setTypedChars([]);
      if (decoded.sharedSheetUrl) {
        setProfile((prev) => {
          if (prev.googleSheetUrl) return prev;
          const next = { ...prev, googleSheetUrl: decoded.sharedSheetUrl! };
          saveProfile(next);
          return next;
        });
      }
      triggerShout(
        `คำท้าดวลจาก ${decoded.challenge.challengerName}!`,
        `ทำลายสถิติ ${decoded.challenge.targetWpm} WPM (${decoded.challenge.targetAcc}%) ให้ได้!`,
        'crimson'
      );
    });

    // Also allow standalone ?sheet=https://script.google.com/... sharing
    const params = new URLSearchParams(window.location.search);
    const sheetParam = params.get('sheet');
    if (sheetParam && isValidSheetUrl(sheetParam)) {
      setProfile((prev) => {
        const next = { ...prev, googleSheetUrl: sheetParam };
        saveProfile(next);
        return next;
      });
    }

    return () => {
      active = false;
    };
  }, [triggerShout]);

  const resetSession = useCallback(
    (nextDossier?: CaseDossier, playGavel = true, keepChallenge = false) => {
      stopCurrentVoice();
      if (nextDossier) {
        setDossier(normalizeDossier(nextDossier));
        if (!keepChallenge) {
          setActiveChallenge(null);
          // Clean ?challenge= from URL when switching to a brand new case
          if (window.location.search.includes('challenge=')) {
            window.history.replaceState({}, '', window.location.pathname);
          }
        }
      }
      setCurrentLineIdx(0);
      setTypedChars([]);
      setStartedAt(null);
      setElapsedSec(0);
      setCorrectChars(0);
      setTotalAttempts(0);
      setErrorCount(0);
      setCombo(0);
      setMaxCombo(0);
      setPatience(100);
      setErrorFlash(false);
      setWrongLayoutWarning(false);
      setLastPressedCode(null);
      setLastHitState('idle');
      setPeekActive(false);
      setVerdictResult(null);
      setSheetSyncStatus('idle');
      sessionKeyStatsRef.current = {};
      wpmHistoryRef.current = [];
      lastSampleSecRef.current = 0;
      lastSpokenWordKeyRef.current = '';
      suppressWordVoiceRef.current = false;

      if (playGavel) {
        audioEngine.playGavelStrike(settings.soundProfile, settings.volume, true);
        const target = nextDossier || dossier;
        triggerShout(
          target.language === 'th' ? 'เปิดศาลพิจารณาคดี!' : 'COURT IN SESSION!',
          target.title,
          'gold'
        );
      }
    },
    [dossier, settings.soundProfile, settings.volume, triggerShout, stopCurrentVoice]
  );

  // Live WPM clock timer (reads latest counts from refs so fast typing >48 WPM never starves the 250ms interval!)
  useEffect(() => {
    if (!startedAt || verdictResult) return;
    const interval = setInterval(() => {
      const sec = (Date.now() - startedAt) / 1000;
      setElapsedSec(sec);
      if (sec - lastSampleSecRef.current >= 1.5) {
        lastSampleSecRef.current = sec;
        const m = computeSpeedMetrics(correctCharsRef.current, totalAttemptsRef.current, sec);
        wpmHistoryRef.current.push({
          sec: Math.round(sec),
          wpm: m.wpm,
          accuracy: m.accuracy,
        });
      }
    }, 250);
    return () => clearInterval(interval);
  }, [startedAt, verdictResult]);

  const metrics = useMemo(
    () => computeSpeedMetrics(correctChars, totalAttempts, elapsedSec),
    [correctChars, totalAttempts, elapsedSec]
  );

  const finalizeSession = useCallback(
    (finalCorrect: number, finalAttempts: number, finalErrors: number, finalMaxCombo: number) => {
      stopCurrentVoice();
      const dur = startedAt ? Math.max(1, (Date.now() - startedAt) / 1000) : 1;
      const finalMetrics = computeSpeedMetrics(finalCorrect, finalAttempts, dur);
      const grade = computeVerdictGrade(finalMetrics.wpm, finalMetrics.accuracy, dossier.language);

      const gradeBonus = { S: 95, A: 65, B: 40, C: 22 }[grade];
      const xpEarned = Math.round(finalCorrect * 0.25 + gradeBonus);

      const weakKeys = Object.entries(sessionKeyStatsRef.current)
        .filter(([, s]) => s.misses > 0)
        .map(([char, s]) => ({
          char,
          misses: s.misses,
          hits: s.hits,
          rate: s.misses / Math.max(1, s.hits + s.misses),
        }))
        .sort((a, b) => b.misses - a.misses || b.rate - a.rate)
        .slice(0, 8);

      const vocabMap = new Map<string, VocabHint>();
      if (dossier.language === 'en') {
        for (const line of dossier.lines) {
          (line.vocab || []).forEach((v) => vocabMap.set(v.word.toLowerCase(), v));
          const words = line.text.match(/[a-zA-Z]{5,}/g) || [];
          for (const w of words) {
            const found = lookupOfflineWord(w);
            if (found && !vocabMap.has(found.word.toLowerCase())) {
              vocabMap.set(found.word.toLowerCase(), found);
            }
          }
        }
      }

      const finalHistory = [
        ...wpmHistoryRef.current,
        { sec: Math.round(dur), wpm: finalMetrics.wpm, accuracy: finalMetrics.accuracy },
      ];

      const baseResult: SessionResult = {
        id: `sess-${Date.now()}`,
        timestamp: Date.now(),
        caseId: dossier.id,
        caseTitle: dossier.title,
        caseCode: dossier.caseCode,
        language: dossier.language,
        sourceKind: dossier.sourceKind,
        wpm: finalMetrics.wpm,
        rawWpm: finalMetrics.rawWpm,
        cpm: finalMetrics.cpm,
        accuracy: finalMetrics.accuracy,
        maxCombo: finalMaxCombo,
        totalChars: finalAttempts,
        correctChars: finalCorrect,
        errorCount: finalErrors,
        durationSec: dur,
        grade,
        xpEarned,
        wpmHistory: finalHistory,
        weakKeys,
        vocabFromSession: Array.from(vocabMap.values()).slice(0, 8),
      };

      const { updated, isNewPersonalBest, previousBestWpm } = recordSessionToProfile(
        profile,
        baseResult,
        sessionKeyStatsRef.current
      );
      setProfile(updated);

      const finalResult: SessionResult = {
        ...baseResult,
        isNewPersonalBest,
        previousBestWpm,
      };

      audioEngine.playWaxStamp(settings.soundProfile, settings.volume);
      canvasRef.current?.burst('#F2D583', 42);
      triggerShout(
        isNewPersonalBest
          ? 'NEW PERSONAL RECORD!'
          : dossier.language === 'th'
          ? 'ปิดสำนวนคดีสมบูรณ์!'
          : 'VERDICT CERTIFIED!',
        `ระดับ ${grade} · ${finalMetrics.wpm} WPM · แม่นยำ ${finalMetrics.accuracy}%`,
        'emerald'
      );

      setVerdictResult(finalResult);

      // Auto-sync to Google Sheets if configured (Item #2)
      if (updated.googleSheetUrl && isValidSheetUrl(updated.googleSheetUrl)) {
        setSheetSyncStatus('syncing');
        submitScoreToGoogleSheet(updated.googleSheetUrl, updated.playerName, finalResult).then(
          (ok) => setSheetSyncStatus(ok ? 'synced' : 'error')
        );
      }
    },
    [dossier, startedAt, profile, settings.soundProfile, settings.volume, triggerShout, stopCurrentVoice]
  );

  const handleSeamSpacesChange = useCallback((seams: Set<number>) => {
    const prev = seamSpacesRef.current;
    let changed = prev.size !== seams.size;
    if (!changed) {
      for (const v of seams) {
        if (!prev.has(v)) {
          changed = true;
          break;
        }
      }
    }
    seamSpacesRef.current = seams;
    if (changed) {
      setSeamVersion((n) => n + 1);
    }
  }, []);

  // Main global keyboard listener
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Shift') setShiftHeld(true);

      if (anyModalOpen) return;

      const activeTag = (document.activeElement?.tagName || '').toLowerCase();
      if (activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select') {
        return;
      }

      // F2 replays / toggles the character voice anytime!
      if (e.key === 'F2') {
        e.preventDefault();
        if (isSpeaking) stopCurrentVoice();
        else playCurrentLineVoice();
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // Unlock autoplay voice on the user's very first typing interaction if browser blocked initial autoplay
      if (pendingVoiceUnlockRef.current && settings.autoVoiceEnabled) {
        playCurrentLineVoice();
      }

      if (e.key === 'Tab') {
        e.preventDefault();
        if (dossier.language === 'en' && settings.translationMode === 'peek') {
          setPeekActive((p) => !p);
        }
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        resetSession(undefined, false, Boolean(activeChallenge));
        return;
      }

      if (e.key === 'Backspace') {
        e.preventDefault();
        if (typedChars.length > 0) {
          // Step back cleanly, jumping back over any auto-bridged row seam space!
          let cut = typedChars.length - 1;
          while (cut > 0 && seamSpacesRef.current.has(cut)) {
            cut -= 1;
          }
          suppressWordVoiceRef.current = true;
          setTypedChars((prev) => prev.slice(0, cut));
          setLastPressedCode('Backspace');
          setLastHitState('idle');
          setTimeout(
            () => setLastPressedCode((prev) => (prev === 'Backspace' ? null : prev)),
            140
          );
          audioEngine.playKeyHit(0, settings.soundProfile, settings.volume * 0.65);
        }
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
      }

      let typedChar: string | null = null;
      if (settings.autoLayoutMapping) {
        typedChar = mapPhysicalKeyToChar(e.code, e.shiftKey, dossier.language);
      } else {
        if (e.key.length === 1) {
          typedChar = e.key;
        }
      }

      if (!typedChar || !currentLine) return;

      // Gracefully absorb a single reflexive Space tap right after crossing a locked row seam;
      // clear immediately on any non-space key so fast typists aren't blocked on 1-letter words!
      if (typedChar === ' ' && Date.now() - justCrossedSeamAtRef.current < 360) {
        justCrossedSeamAtRef.current = 0;
        return;
      }
      if (typedChar !== ' ') {
        justCrossedSeamAtRef.current = 0;
      }

      // Skip any seam spaces ahead of current cursor before evaluating keystroke
      const baseTyped = [...typedChars];
      while (
        baseTyped.length < currentChars.length &&
        seamSpacesRef.current.has(baseTyped.length)
      ) {
        baseTyped.push(currentChars[baseTyped.length]);
      }

      const targetIdx = baseTyped.length;
      const expected = currentChars[targetIdx];
      if (!expected) return;

      if (!startedAt) {
        setStartedAt(Date.now());
      }

      setLastPressedCode(e.code);
      setTimeout(() => setLastPressedCode((prev) => (prev === e.code ? null : prev)), 150);

      const stat = sessionKeyStatsRef.current[expected] || { hits: 0, misses: 0 };
      const isCorrect = typedChar === expected;

      const nextTyped = [...baseTyped, typedChar];

      // Auto-bridge any seam space right after this character so neither end of Row N nor start of Row N+1 is a spacebar!
      let crossedSeam = false;
      while (
        nextTyped.length < currentChars.length &&
        seamSpacesRef.current.has(nextTyped.length)
      ) {
        nextTyped.push(currentChars[nextTyped.length]);
        crossedSeam = true;
      }
      if (crossedSeam) {
        justCrossedSeamAtRef.current = Date.now();
      }

      const nextIdx = nextTyped.length;
      const nextAttempts = totalAttempts + 1;
      const nextCorrect = isCorrect ? correctChars + 1 : correctChars;
      const nextErrors = isCorrect ? errorCount : errorCount + 1;
      const nextCombo = isCorrect ? combo + 1 : 0;
      const nextMaxCombo = Math.max(maxCombo, nextCombo);

      setTotalAttempts(nextAttempts);
      setCorrectChars(nextCorrect);
      setErrorCount(nextErrors);
      setCombo(nextCombo);
      setMaxCombo(nextMaxCombo);

      if (isCorrect) {
        stat.hits += 1;
        sessionKeyStatsRef.current[expected] = stat;

        setLastHitState('hit');
        setErrorFlash(false);
        setWrongLayoutWarning(false);
        setPatience((p) => Math.min(100, p + 1.4));

        audioEngine.playKeyHit(nextCombo, settings.soundProfile, settings.volume);

        if (nextCombo === 25 || nextCombo === 50 || nextCombo === 100) {
          audioEngine.playComboFanfare(settings.soundProfile, settings.volume);
          canvasRef.current?.burst('#F2D583', 26);
          triggerShout(
            `${nextCombo}x STREAK!`,
            dossier.language === 'th' ? 'จังหวะเสมียนศาลสุดเฉียบ!' : 'Flawless courtroom cadence!',
            'gold'
          );
        }
      } else {
        stat.misses += 1;
        sessionKeyStatsRef.current[expected] = stat;

        setLastHitState('miss');
        setErrorFlash(true);
        setTimeout(() => setErrorFlash(false), 260);

        audioEngine.playKeyError(settings.soundProfile, settings.volume);

        if (!settings.autoLayoutMapping && isWrongKeyboardLayout(typedChar, expected, dossier.language)) {
          setWrongLayoutWarning(true);
        }

        if (settings.gameMode === 'trial') {
          setPatience((p) => {
            const nextP = Math.max(10, p - 7);
            if (p >= 45 && nextP < 45) {
              audioEngine.playGavelStrike(settings.soundProfile, settings.volume, false);
              if (!settings.reducedMotion) {
                setGavelShake(true);
                setTimeout(() => setGavelShake(false), 350);
              }
              triggerShout(
                'ORDER IN THE COURT!',
                dossier.language === 'th'
                  ? 'ใจเย็นๆ เน้นความแม่นยำก่อนความเร็ว!'
                  : 'Steady your hands, Clerk — accuracy first!',
                'crimson'
              );
            }
            return nextP;
          });
        }
      }

      if (nextIdx >= currentChars.length) {
        audioEngine.playLineBell(settings.soundProfile, settings.volume);
        const linePerfect = nextTyped.every((ch, i) => ch === currentChars[i]);
        canvasRef.current?.burst(linePerfect ? '#68E0A8' : '#F2D583', 18);
        setPeekActive(false);

        if (currentLineIdx + 1 >= dossier.lines.length) {
          setTypedChars(nextTyped);
          finalizeSession(nextCorrect, nextAttempts, nextErrors, nextMaxCombo);
        } else {
          setCurrentLineIdx((i) => i + 1);
          setTypedChars([]);
        }
      } else {
        setTypedChars(nextTyped);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Shift') setShiftHeld(false);
    };
    const onBlur = () => setShiftHeld(false);

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [
    anyModalOpen,
    dossier,
    activeChallenge,
    currentLine,
    currentChars,
    typedChars,
    currentLineIdx,
    startedAt,
    correctChars,
    totalAttempts,
    errorCount,
    combo,
    maxCombo,
    settings,
    isSpeaking,
    playCurrentLineVoice,
    stopCurrentVoice,
    resetSession,
    finalizeSession,
    triggerShout,
  ]);

  const handleUpdateLineTranslation = useCallback((lineId: string, th: string) => {
    setDossier((prev) => ({
      ...prev,
      lines: prev.lines.map((l) => (l.id === lineId ? { ...l, translationTh: th } : l)),
    }));
  }, []);

  const handleSaveVocab = useCallback(
    (hint: VocabHint) => {
      setProfile((prev) =>
        upsertVocabInProfile(prev, {
          ...hint,
          sourceTitle: dossier.title,
        })
      );
    },
    [dossier.title]
  );

  const isSavedWord = useCallback(
    (word: string) =>
      profile.vocabNotebook.some((v) => v.word.toLowerCase() === word.toLowerCase()),
    [profile.vocabNotebook]
  );

  const handleDeleteVocab = useCallback((word: string) => {
    setProfile((prev) => {
      const next = {
        ...prev,
        vocabNotebook: prev.vocabNotebook.filter(
          (v) => v.word.toLowerCase() !== word.toLowerCase()
        ),
      };
      saveProfile(next);
      return next;
    });
  }, []);

  const handleRateVocabMastery = useCallback((word: string, delta: number) => {
    setProfile((prev) => {
      const next = {
        ...prev,
        vocabNotebook: prev.vocabNotebook.map((v) =>
          v.word.toLowerCase() === word.toLowerCase()
            ? { ...v, mastery: Math.max(0, Math.min(5, v.mastery + delta)) }
            : v
        ),
      };
      saveProfile(next);
      return next;
    });
  }, []);

  const handleQuickSwitchLanguage = (lang: Language) => {
    if (dossier.language === lang) return;
    const match = BUILT_IN_CASES.find(
      (c) => c.language === lang && c.sourceKind === 'court-case'
    );
    if (match) resetSession(match, true);
  };

  const handleQuickRandom = async () => {
    setQuickRandomLoading(true);
    try {
      const live = await loadRandomWikipediaCase(dossier.language, 6);
      resetSession(live, true);
    } catch {
      const pool = [...BUILT_IN_CASES, ...OFFLINE_RANDOM_GEMS].filter(
        (c) => c.language === dossier.language && c.id !== dossier.id
      );
      const pick = pool[Math.floor(Math.random() * pool.length)] || DEFAULT_THAI_CASE;
      resetSession(pick, true);
    } finally {
      setQuickRandomLoading(false);
    }
  };

  const handleSaveCustomStage = useCallback((stage: CaseDossier) => {
    setProfile((prev) => saveCustomStageToProfile(prev, stage));
  }, []);

  const handleDeleteCustomStage = useCallback((stageId: string) => {
    setProfile((prev) => deleteCustomStageFromProfile(prev, stageId));
  }, []);

  const handleImportCustomStages = useCallback((stages: CaseDossier[]) => {
    setProfile((prev) => {
      let next = prev;
      for (const s of stages) {
        next = saveCustomStageToProfile(next, s);
      }
      return next;
    });
  }, []);

  const isBuiltInCase = BUILT_IN_CASES.some((c) => c.id === dossier.id);
  const isCurrentSavedStage = profile.customStages.some(
    (s) => s.id === dossier.id || s.title === dossier.title
  );

  const rank = getRankForXp(profile.xp);
  const currentCaseBestWpm = profile.caseBestWpm?.[dossier.id] || 0;

  return (
    <div
      className={`relative min-h-screen w-full overflow-x-hidden bg-[#0f0b08] text-[#f5efe6] ${
        gavelShake ? 'animate-gavel-shake' : ''
      }`}
    >
      {/* Full-bleed Painterly Courtroom Stage Background */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-0 bg-cover bg-center bg-no-repeat"
        style={{ backgroundImage: `url(${courtroomBg})` }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-0 bg-gradient-to-b from-[#0e0a07]/80 via-[#120d09]/76 to-[#0c0907]/94"
      />
      <div aria-hidden="true" className="lamp-spotlight pointer-events-none fixed inset-0 z-0" />

      <AmbientCanvas ref={canvasRef} disabled={settings.reducedMotion} />
      <CourtShoutOverlay shout={shout} />

      <div className="relative z-10 mx-auto flex min-h-screen max-w-[1220px] flex-col px-3 pb-6 pt-3 sm:px-5 sm:pt-4">
        {/* ================= TOP BRASS NAVIGATION HEADER ================= */}
        <header className="brass-panel-glass flex flex-wrap items-center justify-between gap-2 rounded-2xl px-3.5 py-2 sm:px-4">
          <div className="flex items-center gap-2.5">
            <img
              src={sealImg}
              alt="Court Scribe Crest"
              className="h-9 w-9 rounded-full border border-[#d4af37]/70 object-cover shadow-[0_0_16px_rgba(212,175,55,0.35)]"
            />
            <div>
              <div className="flex items-center gap-1.5">
                <h1 className="font-display text-sm font-extrabold tracking-[0.12em] text-[#f5d87e] sm:text-base">
                  COURT SCRIBE
                </h1>
                <span className="hidden rounded bg-[#d4af37]/15 px-1.5 py-0.5 text-[10px] font-bold text-[#f2d583] xl:inline">
                  บันทึกบัลลังก์
                </span>
              </div>
              <div className="text-[11px] text-[#bba88e]">
                {profile.playerName || rank.titleTh} · Lv.{rank.level}
              </div>
            </div>
          </div>

          <div className="inline-flex overflow-hidden rounded-xl border border-[#d4af37]/35 bg-black/45 p-0.5 text-xs font-bold">
            <button
              type="button"
              onClick={() => handleQuickSwitchLanguage('th')}
              className={`rounded-lg px-2.5 py-1.5 transition cursor-pointer ${
                dossier.language === 'th'
                  ? 'bg-gradient-to-b from-[#e4c25e] to-[#b88f28] text-[#140e07]'
                  : 'text-[#d7c6ae] hover:text-white'
              }`}
            >
              ภาษาไทย
            </button>
            <button
              type="button"
              onClick={() => handleQuickSwitchLanguage('en')}
              className={`rounded-lg px-2.5 py-1.5 transition cursor-pointer ${
                dossier.language === 'en'
                  ? 'bg-gradient-to-b from-[#e4c25e] to-[#b88f28] text-[#140e07]'
                  : 'text-[#d7c6ae] hover:text-white'
              }`}
            >
              English + แปลไทย
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setSourceModalTab('cases');
                setSourceModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-b from-[#e4c25e] to-[#b88f28] px-3 py-1.5 text-xs font-extrabold text-[#140e07] shadow-[0_0_16px_rgba(212,175,55,0.3)] transition hover:brightness-110 cursor-pointer"
            >
              <Books weight="fill" className="h-4 w-4" />
              <span>เลือกคดี / แหล่งข้อมูล</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setSourceModalTab('youtube');
                setSourceModalOpen(true);
              }}
              title="แปะลิงก์ YouTube"
              className="hidden items-center gap-1.5 rounded-xl border border-[#d94141]/45 bg-[#d94141]/15 px-2.5 py-2 text-xs font-bold text-[#ffbdbd] transition hover:bg-[#d94141]/25 cursor-pointer md:inline-flex"
            >
              <YoutubeLogo weight="fill" className="h-4 w-4 text-[#ff5252]" />
              YouTube
            </button>

            <button
              type="button"
              onClick={() => {
                setSourceModalTab('wikipedia');
                setSourceModalOpen(true);
              }}
              title="วางลิงก์หรือค้นหา Wikipedia"
              className="hidden items-center gap-1.5 rounded-xl border border-[#3d75b5]/45 bg-[#3d75b5]/15 px-2.5 py-2 text-xs font-bold text-[#b8d8ff] transition hover:bg-[#3d75b5]/25 cursor-pointer lg:inline-flex"
            >
              <GlobeHemisphereWest weight="duotone" className="h-4 w-4" />
              Wiki
            </button>

            <button
              type="button"
              disabled={quickRandomLoading}
              onClick={handleQuickRandom}
              title="สุ่มบทความใหม่ทันที"
              className="inline-flex items-center gap-1 rounded-xl border border-[#d4af37]/30 bg-white/5 px-2.5 py-2 text-xs font-bold text-[#f2d583] transition hover:bg-white/10 disabled:opacity-50 cursor-pointer"
            >
              {quickRandomLoading ? (
                <SpinnerGap className="h-4 w-4 animate-spin" />
              ) : (
                <Shuffle weight="bold" className="h-4 w-4" />
              )}
              <span className="hidden sm:inline">สุ่ม</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setProfileModalTab('sheets');
                setProfileModalOpen(true);
              }}
              title="ตารางสถิติออนไลน์ & เชื่อมต่อ Google Sheets"
              className="inline-flex items-center gap-1 rounded-xl border border-[#2ea673]/40 bg-[#2ea673]/14 px-2.5 py-2 text-xs font-bold text-[#88ebb9] transition hover:bg-[#2ea673]/25 cursor-pointer"
            >
              <Table weight="duotone" className="h-4 w-4" />
              <span className="hidden xl:inline">สถิติ Sheet</span>
            </button>

            <button
              type="button"
              onClick={() => setVocabModalOpen(true)}
              title="สมุดคำศัพท์ภาษาอังกฤษ"
              className="relative inline-flex items-center gap-1 rounded-xl border border-white/12 bg-white/5 px-2.5 py-2 text-xs font-bold text-[#e5d8c3] transition hover:bg-white/10 cursor-pointer"
            >
              <BookmarkSimple weight="duotone" className="h-4 w-4 text-[#79e3b1]" />
              <span className="hidden sm:inline">ศัพท์</span>
              <span className="rounded-full bg-[#2ea673]/30 px-1.5 py-0.2 font-mono-num text-[10px] text-[#88ebb9]">
                {profile.vocabNotebook.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setProfileModalTab('career');
                setProfileModalOpen(true);
              }}
              aria-label="สถิติและยศเสมียนศาล"
              title="สถิติและยศเสมียนศาล"
              className="rounded-xl border border-white/12 bg-white/5 p-2 text-[#f2d583] transition hover:bg-white/10 cursor-pointer"
            >
              <Medal weight="duotone" className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={() =>
                updateSettings({
                  soundProfile:
                    settings.soundProfile === 'silent' ? 'brass-typewriter' : 'silent',
                })
              }
              aria-label="เปิด/ปิดเสียงพิมพ์"
              title="เปิด/ปิดเสียงพิมพ์ดีด"
              className="rounded-xl border border-white/12 bg-white/5 p-2 text-[#e5d8c3] transition hover:bg-white/10 cursor-pointer"
            >
              {settings.soundProfile === 'silent' ? (
                <SpeakerSlash className="h-4 w-4 text-[#a8957c]" />
              ) : (
                <SpeakerHigh weight="duotone" className="h-4 w-4 text-[#f2d583]" />
              )}
            </button>

            <button
              type="button"
              onClick={() => setSettingsModalOpen(true)}
              aria-label="ตั้งค่า"
              title="ตั้งค่าเกม"
              className="rounded-xl border border-white/12 bg-white/5 p-2 text-[#e5d8c3] transition hover:bg-white/10 cursor-pointer"
            >
              <GearSix weight="duotone" className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* ================= MAIN COURTROOM GAMEPLAY AREA ================= */}
        <main className="mt-3.5 flex flex-1 flex-col gap-3.5">
          <CourtroomStage
            dossier={dossier}
            currentLine={currentLine}
            currentLineIdx={currentLineIdx}
            wpm={metrics.wpm}
            accuracy={metrics.accuracy}
            combo={combo}
            patience={patience}
            gameMode={settings.gameMode}
            lastHitState={lastHitState}
            progressPct={progressPct}
            isSpeaking={isSpeaking}
            autoplayBlocked={autoplayBlocked}
            autoVoiceEnabled={settings.autoVoiceEnabled}
            voiceMode={settings.voiceMode}
            voiceRate={settings.voiceRate}
            activeWordText={activeWord?.text}
            onPlayVoice={() => playCurrentLineVoice(false)}
            onStopVoice={stopCurrentVoice}
            onToggleAutoVoice={() => {
              const next = !settings.autoVoiceEnabled;
              updateSettings({ autoVoiceEnabled: next });
              if (!next) stopCurrentVoice();
              else lastSpokenWordKeyRef.current = '';
            }}
            onChangeVoiceMode={(m) => {
              lastSpokenWordKeyRef.current = '';
              updateSettings({ voiceMode: m });
            }}
            onChangeVoiceRate={(r) => updateSettings({ voiceRate: r, ttsRate: r })}
            activeChallenge={activeChallenge}
            personalBestWpm={currentCaseBestWpm}
            canSaveAsStage={!isBuiltInCase}
            isSavedStage={isCurrentSavedStage}
            onSaveAsStage={() => handleSaveCustomStage(dossier)}
          />

          <TranscriptPaper
            dossier={dossier}
            currentLineIdx={currentLineIdx}
            charIndex={charIndex}
            typedChars={typedChars}
            errorFlash={errorFlash}
            wrongLayoutWarning={wrongLayoutWarning}
            autoLayoutEnabled={settings.autoLayoutMapping}
            onEnableAutoLayout={() => {
              updateSettings({ autoLayoutMapping: true });
              setWrongLayoutWarning(false);
            }}
            translationMode={settings.translationMode}
            onChangeTranslationMode={(m) => updateSettings({ translationMode: m })}
            ttsRate={settings.voiceRate}
            fontSize={settings.fontSize}
            isSavedWord={isSavedWord}
            onSaveVocab={handleSaveVocab}
            onFocusTyping={() => {
              if (document.activeElement instanceof HTMLElement) {
                document.activeElement.blur();
              }
            }}
            peekActive={peekActive}
            onPeekToggle={setPeekActive}
            onUpdateLineTranslation={handleUpdateLineTranslation}
            onSeamSpacesChange={handleSeamSpacesChange}
            onPlayVoice={() => playCurrentLineVoice(true)}
            activeWordRange={
              settings.voiceMode === 'word' && activeWord
                ? { cpStart: activeWord.cpStart, cpEnd: activeWord.cpEnd }
                : null
            }
          />

          <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-[#cbb89d]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#d4af37]/30 bg-black/45 px-3 py-1">
                <span className="h-2 w-2 rounded-full bg-[#2ea673] shadow-[0_0_8px_#2ea673]" />
                <span>พร้อมพิมพ์ทันที · Backspace แก้คำผิด · F2 ฟังเสียงซ้ำ</span>
              </span>

              <button
                type="button"
                onClick={() =>
                  updateSettings({ autoLayoutMapping: !settings.autoLayoutMapping })
                }
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-semibold transition cursor-pointer ${
                  settings.autoLayoutMapping
                    ? 'border-[#68e0a8]/60 bg-[#2ea673]/20 text-[#98f2c8]'
                    : 'border-white/15 bg-black/40 text-[#cbb89d] hover:border-[#d4af37]/50'
                }`}
                title="เปิดแล้วไม่ต้องกดสลับภาษาไทย/อังกฤษที่ระบบ Windows"
              >
                <Keyboard weight="duotone" className="h-3.5 w-3.5" />
                {settings.autoLayoutMapping
                  ? 'Auto-Layout: เปิด (พิมพ์ไม่ต้องสลับภาษา)'
                  : 'Auto-Layout: ปิด (ใช้ภาษาคีย์บอร์ดเครื่อง)'}
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => updateSettings({ showKeyboard: !settings.showKeyboard })}
                className="rounded-lg border border-white/15 bg-black/40 px-2.5 py-1 text-[11px] font-semibold text-[#d7c6ae] hover:bg-white/10 cursor-pointer"
              >
                {settings.showKeyboard ? 'ซ่อนแป้นพิมพ์' : 'แสดงแป้นพิมพ์'}
              </button>
              <button
                type="button"
                onClick={() => resetSession(undefined, false, Boolean(activeChallenge))}
                className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-black/40 px-2.5 py-1 text-[11px] font-semibold text-[#d7c6ae] hover:bg-white/10 cursor-pointer"
              >
                <ArrowsClockwise className="h-3.5 w-3.5" />
                เริ่มใหม่ (Esc)
              </button>
            </div>
          </div>

          {settings.showKeyboard && (
            <VirtualKeyboard
              language={dossier.language}
              nextChar={nextChar}
              lastPressedCode={lastPressedCode}
              lastHitState={lastHitState}
              showFingerHands={settings.showFingerHands}
              shiftHeld={shiftHeld}
            />
          )}
        </main>
      </div>

      {/* ================= MODALS ================= */}
      <SourcePickerModal
        open={sourceModalOpen}
        onClose={() => setSourceModalOpen(false)}
        initialTab={sourceModalTab}
        onSelectDossier={(d) => resetSession(d, true, false)}
        customStages={profile.customStages}
        onSaveCustomStage={handleSaveCustomStage}
        onDeleteCustomStage={handleDeleteCustomStage}
        onImportCustomStages={handleImportCustomStages}
        googleSheetUrl={profile.googleSheetUrl}
      />

      <VerdictModal
        result={verdictResult}
        dossier={dossier}
        playerName={profile.playerName}
        onChangePlayerName={(name) => updateProfile({ playerName: name })}
        googleSheetUrl={profile.googleSheetUrl}
        sheetSyncStatus={sheetSyncStatus}
        activeChallenge={activeChallenge}
        onOpenGoogleSheets={() => {
          setVerdictResult(null);
          setProfileModalTab('sheets');
          setProfileModalOpen(true);
        }}
        onReplay={() => resetSession(undefined, true, Boolean(activeChallenge))}
        onOpenSources={() => {
          setVerdictResult(null);
          setSourceModalTab('cases');
          setSourceModalOpen(true);
        }}
        onStartTargetedDrill={(weakChars) => {
          const drill = buildTargetedWeakKeyDrill(weakChars, dossier.language);
          resetSession(drill, true, false);
        }}
        onRandomNext={() => {
          setVerdictResult(null);
          handleQuickRandom();
        }}
        onSaveVocab={handleSaveVocab}
        isSavedWord={isSavedWord}
      />

      <VocabNotebookModal
        open={vocabModalOpen}
        onClose={() => setVocabModalOpen(false)}
        items={profile.vocabNotebook}
        onDeleteWord={handleDeleteVocab}
        onRateMastery={handleRateVocabMastery}
      />

      <ProfileStatsModal
        open={profileModalOpen}
        initialTab={profileModalTab}
        onClose={() => setProfileModalOpen(false)}
        profile={profile}
        onUpdateProfile={updateProfile}
        onImportProfile={(next) => {
          saveProfile(next);
          setProfile(next);
        }}
      />

      <SettingsModal
        open={settingsModalOpen}
        onClose={() => setSettingsModalOpen(false)}
        settings={settings}
        onChange={updateSettings}
      />
    </div>
  );
}

export default App;
