import Purchases from 'react-native-purchases';
import PlayIntegrity from 'react-native-google-play-integrity';
import { Audio } from 'expo-av';
import * as Application from 'expo-application';
import * as Speech from 'expo-speech';
import { ExpoSpeechRecognitionModule, useSpeechRecognitionEvent } from 'expo-speech-recognition';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, KeyboardAvoidingView, Linking, Platform, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Buffer } from 'buffer';

// Identifiants de l'entretien en cours, envoyés à /api/chat et /api/speech.
type SessionAuth = { token: string | null; userId: string | null };

const sessionHeaders = (auth: SessionAuth): Record<string, string> => ({
  ...(auth.token ? { 'x-session-token': auth.token } : {}),
  ...(auth.userId ? { 'x-user-id': auth.userId } : {}),
});

// Erreur renvoyée par le serveur : code HTTP (0 = pas de réseau) et code d'erreur éventuel.
class ApiError extends Error {
  status: number;
  code: string | null;
  constructor(status: number, code: string | null = null) {
    super(`HTTP ${status}`);
    this.status = status;
    this.code = code;
  }
}

const readErrorCode = async (res: Response): Promise<string | null> => {
  try {
    const data = await res.json();
    return typeof data?.error === 'string' ? data.error : null;
  } catch {
    return null;
  }
};

const PRO_NOT_ACTIVE_MESSAGE = "Ton abonnement n'a pas été reconnu. Essaie \"Restaurer mes achats\" sur l'écran d'achat.";

const apiErrorMessage = (status: number, code: string | null = null) => {
  if (code === 'session_quota_exceeded') return "Cet entretien a atteint sa limite d'échanges. Lance un nouvel entretien pour continuer.";
  if (code === 'pro_not_active') return PRO_NOT_ACTIVE_MESSAGE;
  if (status === 402) return "Accès refusé : aucun essai, crédit ou abonnement actif n'a été reconnu pour cet entretien. Relance un entretien depuis l'accueil.";
  if (status === 429) return 'Trop de demandes en peu de temps. Patiente quelques secondes, puis réessaie.';
  if (status === 413) return 'Ta réponse est trop longue. Essaie de la raccourcir.';
  return 'Le serveur ne répond pas pour le moment. Vérifie ta connexion et réessaie.';
};

// Le modèle et la longueur de réponse sont fixés par le serveur.
const callClaude = async (messages: any[], system: string, auth: SessionAuth) => {
  let res: Response;
  try {
    res = await fetch('https://interview-coach2-sooty.vercel.app/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sessionHeaders(auth) },
      body: JSON.stringify({ system, messages }),
    });
  } catch {
    throw new ApiError(0);
  }
  if (!res.ok) throw new ApiError(res.status, await readErrorCode(res));
  const data = await res.json();
  return data.content?.[0]?.text || '';
};

function cleanForSpeech(text: string) {
  return text
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/#{1,6}\s/g, '')
    .replace(/`{1,3}(.*?)`{1,3}/g, '$1')
    .replace(/[_~]/g, '')
    .trim();
}

let currentSound: Audio.Sound | null = null;
// Incrémenté à l'ouverture du micro : une voix encore en téléchargement ne sera pas jouée.
let speechGeneration = 0;

const speak = async (text: string, gender: 'homme' | 'femme', auth: SessionAuth) => {
  try {
    if (currentSound) {
      await currentSound.unloadAsync();
      currentSound = null;
    }
    const generation = speechGeneration;
    const cleanText = cleanForSpeech(text);
    const voice = gender === 'femme' ? 'nova' : 'onyx';
    const res = await fetch('https://interview-coach2-sooty.vercel.app/api/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sessionHeaders(auth) },
      body: JSON.stringify({ text: cleanText, voice }),
    });
    if (!res.ok) {
      // Le texte reste affiché : on n'interrompt pas l'entretien pour la voix.
      console.log('Voix indisponible, code', res.status);
      return;
    }
    const data = await res.json();
    if (!data.audio || generation !== speechGeneration) return;
    const uri = `data:audio/mp3;base64,${data.audio}`;
    const { sound } = await Audio.Sound.createAsync({ uri }, { shouldPlay: true });
    currentSound = sound;
  } catch (e) {
    console.log('Erreur speak:', e);
  }
};

type Feedback = {
  score?: number;
  conseil?: string;
  prochaine_question?: string;
  fin_entretien?: boolean;
};
export default function HomeScreen() {
  const insets = useSafeAreaInsets();
  const [screen, setScreen] = useState('home');
  const [sector, setSector] = useState<string | null>(null);
  const [level, setLevel] = useState<string | null>(null);
  const [cv, setCv] = useState('');
  const [jobAd, setJobAd] = useState('');
  const [voiceGender, setVoiceGender] = useState<'homme' | 'femme'>('homme');
  const [minQuestions, setMinQuestions] = useState(5);
  const [maxQuestions, setMaxQuestions] = useState(20);
  const [company, setCompany] = useState<string | null>(null);
  const [role, setRole] = useState('');
  const [messages, setMessages] = useState<any[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [scores, setScores] = useState<number[]>([]);
  const [questionCount, setQuestionCount] = useState(0);
  const [history, setHistory] = useState<any[]>([]);
  const [isRecording, setIsRecording] = useState(false);
  const [credits, setCredits] = useState<number | null>(null);
  const [offerings, setOfferings] = useState<any>(null);
  const [isPro, setIsPro] = useState(false);
  const [integrityResult, setIntegrityResult] = useState<string>('');
  const [isTrialMode, setIsTrialMode] = useState(false);
const [trialQuestionsUsed, setTrialQuestionsUsed] = useState(0);
const [checkingEligibility, setCheckingEligibility] = useState(false);
  const scrollRef = useRef<ScrollView>(null);
  // Jeton de session + ID RevenueCat, valables pour tout l'entretien en cours.
  const sessionAuthRef = useRef<SessionAuth>({ token: null, userId: null });

  useEffect(() => {
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 100);
  }, [messages, loading, input]);
  // Relit le solde sur le serveur ; renvoie le solde, ou null en cas d'erreur.
  const fetchCredits = async (): Promise<number | null> => {
  try {
    const userId = await Purchases.getAppUserID();
    const res = await fetch(`https://interview-coach2-sooty.vercel.app/api/credits?userId=${encodeURIComponent(userId)}`);
    if (!res.ok) return null;
    const data = await res.json();
    const balance = Number(data.credits ?? 0) || 0;
    setCredits(balance);
    return balance;
  } catch (e) {
    console.log('Erreur fetchCredits:', e);
    return null;
  }
};
const fetchOfferings = async () => {
  try {
    const offerings = await Purchases.getOfferings();
    console.log('OFFERINGS RAW:', JSON.stringify(offerings, null, 2));
    console.log('CURRENT OFFERING:', offerings.current);
    console.log('PACKAGES:', offerings.current?.availablePackages?.map((p: any) => p.identifier));
    setOfferings(offerings.current);
  } catch (e) {
    console.log('Erreur fetchOfferings:', e);
  }
};
useEffect(() => {
  fetchCredits();
  fetchOfferings();
  checkSubscription();
}, []);
// Rafraîchit isPro depuis RevenueCat ; renvoie l'état Pro (false en cas d'erreur).
const checkSubscription = async (): Promise<boolean> => {
  try {
    const customerInfo = await Purchases.getCustomerInfo();
    const active = customerInfo.entitlements.active['Unlimited'] !== undefined;
    setIsPro(active);
    return active;
  } catch (e) {
    console.log('Erreur checkSubscription:', e);
    return false;
  }
};

// --- Achats : les crédits sont ajoutés par le serveur (webhook RevenueCat) ---
const [purchasing, setPurchasing] = useState(false);
const [purchaseStatus, setPurchaseStatus] = useState<string | null>(null);
// Renonciation au droit de rétractation : décochée à chaque ouverture du paywall.
const [waiverAccepted, setWaiverAccepted] = useState(false);
// ID support : identifiant RevenueCat affiché en bas du paywall (voir docs/support-credits.md).
const [supportId, setSupportId] = useState<string | null>(null);
useEffect(() => {
  if (screen !== 'paywall') return;
  setWaiverAccepted(false);
  Purchases.getAppUserID()
    .then(setSupportId)
    .catch((e) => console.log('Erreur getAppUserID:', e));
}, [screen]);
const purchaseDisabled = purchasing || !waiverAccepted;
const TERMS_URL = 'https://emmelio.fr/recruito/conditions-utilisation.html';

const isPurchaseCancelled = (e: any) =>
  e?.userCancelled === true || e?.code === Purchases.PURCHASES_ERROR_CODE.PURCHASE_CANCELLED_ERROR;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Relit le solde toutes les 1,5 s pendant ~10 s, jusqu'à ce qu'il dépasse « before ».
const waitForCreditIncrease = async (before: number): Promise<number | null> => {
  for (let i = 0; i < 7; i++) {
    await wait(1500);
    const balance = await fetchCredits();
    if (balance !== null && balance > before) return balance;
  }
  return null;
};

const findPackage = (identifier: string) =>
  offerings?.availablePackages?.find((p: any) => p.identifier === identifier);

const buyPack = async (identifier: 'custom' | 'custom2') => {
  if (purchaseDisabled) return;
  const pkg = findPackage(identifier);
  if (!pkg) {
    Alert.alert('Offre indisponible', 'Cette offre ne peut pas être chargée pour le moment. Réessaie dans un instant.');
    return;
  }
  setPurchasing(true);
  try {
    const before = (await fetchCredits()) ?? credits ?? 0;
    await Purchases.purchasePackage(pkg);
    setPurchaseStatus('Achat en cours de validation…');
    const balance = await waitForCreditIncrease(before);
    if (balance !== null) {
      Alert.alert('Achat confirmé', `Tu as maintenant ${balance} crédit${balance > 1 ? 's' : ''}.`);
    } else {
      Alert.alert(
        'Achat en cours de validation',
        'Ton paiement est bien enregistré. Tes crédits apparaîtront dans quelques instants.',
      );
    }
    setScreen('home');
  } catch (e) {
    if (!isPurchaseCancelled(e)) {
      console.log('Erreur achat:', e);
      Alert.alert('Achat impossible', "L'achat n'a pas pu aboutir. Tu n'as pas été débité. Réessaie plus tard.");
    }
  } finally {
    setPurchasing(false);
    setPurchaseStatus(null);
  }
};

// Restaure les achats du compte Google Play, puis rafraîchit isPro et le solde.
const restorePurchases = async () => {
  if (purchasing) return;
  setPurchasing(true);
  setPurchaseStatus('Restauration en cours…');
  try {
    await Purchases.restorePurchases();
    const active = await checkSubscription();
    await fetchCredits();
    Alert.alert(
      active ? 'Abonnement Pro restauré' : 'Aucun abonnement à restaurer.',
      active
        ? 'Tes entretiens sont de nouveau illimités.'
        : "Les crédits des packs restent liés à l'installation sur laquelle ils ont été achetés.",
    );
    if (active) setScreen('home');
  } catch (e) {
    console.log('Erreur restauration:', e);
    Alert.alert('Restauration impossible', "La restauration n'a pas pu aboutir. Vérifie ta connexion et réessaie.");
  } finally {
    setPurchasing(false);
    setPurchaseStatus(null);
  }
};

const buySubscription = async () => {
  if (purchaseDisabled) return;
  const pkg = findPackage('$rc_monthly');
  if (!pkg) {
    Alert.alert('Offre indisponible', 'Cette offre ne peut pas être chargée pour le moment. Réessaie dans un instant.');
    return;
  }
  setPurchasing(true);
  try {
    await Purchases.purchasePackage(pkg);
    setPurchaseStatus('Achat en cours de validation…');
    const active = await checkSubscription();
    Alert.alert(
      active ? 'Abonnement Pro activé' : 'Achat en cours de validation',
      active
        ? 'Tes entretiens sont maintenant illimités.'
        : 'Ton paiement est bien enregistré. Ton abonnement sera actif dans quelques instants.',
    );
    setScreen('home');
  } catch (e) {
    if (!isPurchaseCancelled(e)) {
      console.log('Erreur achat:', e);
      Alert.alert('Achat impossible', "L'achat n'a pas pu aboutir. Tu n'as pas été débité. Réessaie plus tard.");
    }
  } finally {
    setPurchasing(false);
    setPurchaseStatus(null);
  }
};
// --- Micro : dictée continue, envoi uniquement au 2e appui (■) ---
const committedTextRef = useRef('');   // segments déjà finalisés (toute la réponse)
const interimTextRef = useRef('');     // segment en cours de reconnaissance
const recordingRef = useRef(false);    // la dictée est-elle en cours ?
const userStoppedRef = useRef(false);  // arrêt demandé par l'utilisateur (■)
const discardRef = useRef(false);      // arrêt sans envoi (sortie de l'écran entretien)
const restartCountRef = useRef(0);     // relances successives sans aucun résultat
const fatalErrorRef = useRef(false);   // erreur qui empêche toute relance
const engineActiveRef = useRef(false); // le moteur de reconnaissance tourne-t-il ?

const RECOGNITION_OPTIONS = { lang: 'fr-FR', continuous: true, interimResults: true };
const MAX_SILENT_RESTARTS = 20;

const joinText = (a: string, b: string) => [a.trim(), b.trim()].filter(Boolean).join(' ');
const currentAnswer = () => joinText(committedTextRef.current, interimTextRef.current);

const resetDictation = () => {
  committedTextRef.current = '';
  interimTextRef.current = '';
  setInput('');
};

useSpeechRecognitionEvent('result', (event) => {
  const transcript = event.results[0]?.transcript ?? '';
  restartCountRef.current = 0;
  if (event.isFinal) {
    // Segment terminé : on l'ajoute au texte déjà dicté, sans l'écraser.
    committedTextRef.current = joinText(committedTextRef.current, transcript);
    interimTextRef.current = '';
  } else {
    interimTextRef.current = transcript;
  }
  setInput(currentAnswer());
});

useSpeechRecognitionEvent('error', (event) => {
  console.log('Erreur reconnaissance vocale:', event.error, event.message);
  // Silence ou coupure passagère : l'événement 'end' qui suit relancera le micro.
  const recoverable = ['no-speech', 'speech-timeout', 'client', 'busy', 'unknown', 'aborted'];
  if (!recoverable.includes(event.error)) fatalErrorRef.current = true;
});

useSpeechRecognitionEvent('start', () => {
  engineActiveRef.current = true;
});

useSpeechRecognitionEvent('end', () => {
  engineActiveRef.current = false;
  if (!recordingRef.current) return;

  // Arrêt automatique (silence, Android…) : on relance sans rien envoyer.
  if (!userStoppedRef.current && !fatalErrorRef.current && restartCountRef.current < MAX_SILENT_RESTARTS) {
    restartCountRef.current += 1;
    // Le segment en cours est conservé comme texte acquis.
    committedTextRef.current = currentAnswer();
    interimTextRef.current = '';
    setTimeout(() => {
      if (recordingRef.current && !userStoppedRef.current) {
        ExpoSpeechRecognitionModule.start(RECOGNITION_OPTIONS);
      }
    }, 250);
    return;
  }

  finishRecording();
});

// Arrêt définitif de la dictée (appelé une seule fois).
const finishRecording = () => {
  if (!recordingRef.current) return;
  recordingRef.current = false;
  setIsRecording(false);
  const answer = currentAnswer();

  if (userStoppedRef.current && !discardRef.current) {
    // 2e appui sur ■ : on envoie la réponse complète (rien si rien n'a été dit).
    resetDictation();
    if (answer) sendAnswer(answer);
  } else if (discardRef.current) {
    resetDictation();
  } else {
    // Erreur bloquante : on garde le texte dicté, le prochain appui sur 🎤 le complétera.
    committedTextRef.current = answer;
    interimTextRef.current = '';
    Alert.alert('Micro interrompu', 'La reconnaissance vocale s\'est arrêtée. Appuie sur 🎤 pour reprendre ta réponse.');
  }
};

// Si on quitte l'écran d'entretien en pleine dictée, on coupe le micro sans rien envoyer.
useEffect(() => {
  if (screen === 'interview') return;
  if (recordingRef.current) {
    discardRef.current = true;
    userStoppedRef.current = true;
    recordingRef.current = false;
    setIsRecording(false);
    ExpoSpeechRecognitionModule.abort();
  }
  // Pas de texte dicté qui traîne d'un entretien à l'autre.
  committedTextRef.current = '';
  interimTextRef.current = '';
}, [screen]);

  const getSystem = () => `Tu es un recruteur senior chez ${company}, pour un poste de ${role} niveau ${level}, dans le secteur ${sector}. Le recruteur qui mène l'entretien s'appelle d'un prénom lié au genre choisi ${voiceGender === 'femme' ? 'féminin' : 'masculin'}, invente les toi-même.${cv ? `Voici le CV du candidat : ${cv}.` : ''}${jobAd ? `Voici l'annonce du poste : ${jobAd}.` : ''} ${cv || jobAd ? 'Base tes questions sur ces informations pour personnaliser l\'entretien, comme un vrai recruteur qui a lu le dossier du candidat.' : ''}

RÈGLES SUR LE NOMBRE DE QUESTIONS :
Fourchette autorisée : entre ${minQuestions} et ${maxQuestions} questions.
Après chaque réponse, évalue si elle est complète. Si elle est vague ou hors-sujet, tu peux relancer avant de passer à la suite. Si le candidat enchaîne des réponses faibles, tu peux clore avant ${maxQuestions}, comme un vrai recruteur qui n'est plus convaincu — indique-le via "fin_entretien":true et explique pourquoi dans "conseil". Si le candidat s'en sort bien, va jusqu'à ${maxQuestions} pour couvrir un entretien complet. Ne dépasse jamais ${maxQuestions}, ne t'arrête jamais avant ${minQuestions} sauf réponses très hors-sujet répétées.

RÈGLE SUR LA RÉMUNÉRATION :
N'aborde JAMAIS spontanément le salaire, sauf si l'annonce du poste en mentionne un. Dans ce cas, tu peux l'évoquer une seule fois, à un moment naturel (idéalement en fin d'entretien) : "Le poste est annoncé à [montant]. Est-ce en ligne avec vos attentes ?" Si le candidat rebondit, enchaîne sur la négociation. S'il n'y donne pas suite, n'insiste pas et n'y reviens pas.

Pose UNE question à la fois. Après chaque réponse, réponds UNIQUEMENT en JSON: {"score":0-100,"points_forts":["..."],"points_amelioration":["..."],"vocabulaire":"...","conseil":"...","prochaine_question":"...","fin_entretien":false}. Premier message: présente-toi et pose la première question (sans JSON). Réponds en français. N'utilise JAMAIS de markdown (pas d'astérisques, pas de dièses, pas de backticks, pas de tirets). Écris en texte brut uniquement. Retourne le JSON brut sans formatage. Dans "vocabulaire", analyse en une phrase courte le niveau de langage du candidat (mots de remplissage comme "euh"/"du coup", précision du vocabulaire professionnel, répétitions), avec un conseil concret pour l'améliorer.`;

  const startRecording = async () => {
    Speech.stop();
    // Coupe la voix du recruteur (expo-av) pour qu'elle ne soit pas captée par le micro.
    speechGeneration += 1;
    if (currentSound) {
      const sound = currentSound;
      currentSound = null;
      try {
        await sound.stopAsync();
        await sound.unloadAsync();
      } catch (e) {
        console.log('Erreur arrêt voix recruteur:', e);
      }
    }
    const { granted } = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
    if (!granted) return;
    // Le texte éventuellement conservé après une erreur est gardé et complété.
    userStoppedRef.current = false;
    discardRef.current = false;
    fatalErrorRef.current = false;
    restartCountRef.current = 0;
    recordingRef.current = true;
    setIsRecording(true);
    setInput(currentAnswer());
    ExpoSpeechRecognitionModule.start(RECOGNITION_OPTIONS);
  };

  const stopRecording = () => {
    // L'envoi se fait dans 'end', une fois le dernier segment reconnu.
    userStoppedRef.current = true;
    if (!engineActiveRef.current) {
      // Appui pendant une relance automatique : le moteur n'écoute pas (ou démarre à peine).
      ExpoSpeechRecognitionModule.abort();
      finishRecording();
      return;
    }
    ExpoSpeechRecognitionModule.stop();
    // Filet de sécurité si 'end' n'arrive jamais : on ne reste pas bloqué.
    setTimeout(() => {
      if (recordingRef.current && userStoppedRef.current) {
        ExpoSpeechRecognitionModule.abort();
        finishRecording();
      }
    }, 4000);
  };
const testPlayIntegrity = async () => {
  try {
    const isAvailable = await PlayIntegrity.isPlayIntegrityAvailable();
    if (!isAvailable) {
      setIntegrityResult('Non disponible sur cet appareil');
      return;
    }
    await PlayIntegrity.prepareStandardIntegrityTokenProvider('205330469023');
const rawNonce = 'test-nonce-' + Date.now();
const nonce = Buffer.from(rawNonce)
  .toString('base64')
  .replace(/\+/g, '-')
  .replace(/\//g, '_')
  .replace(/=+$/, '');
const token = await PlayIntegrity.requestIntegrityToken(nonce);
    setIntegrityResult('✅ Token généré (' + token.length + ' caractères)');
  } catch (e: any) {
    setIntegrityResult('❌ Erreur: ' + (e.message || e.code || String(e)));
  }
};
// Renvoie le jeton de session d'essai si l'appareil est éligible, sinon null.
// Identifiant Android de l'appareil (ANDROID_ID) : stable après une réinstallation,
// ne change qu'après une réinitialisation d'usine. Même format accepté que côté serveur.
const getTrialDeviceId = (): string | null => {
  if (Platform.OS !== 'android') return null;
  try {
    const id = Application.getAndroidId();
    return typeof id === 'string' && /^[A-Za-z0-9$:._@-]{1,128}$/.test(id) ? id : null;
  } catch (e) {
    console.log('Erreur getAndroidId:', e);
    return null;
  }
};

const checkTrialEligibility = async (): Promise<string | null> => {
  try {
    const deviceId = getTrialDeviceId();
    if (!deviceId) return null;

    const isAvailable = await PlayIntegrity.isPlayIntegrityAvailable();
    if (!isAvailable) return null;

    await PlayIntegrity.prepareStandardIntegrityTokenProvider('205330469023');
    const rawNonce = 'trial-' + Date.now();
    const nonce = Buffer.from(rawNonce)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const integrityToken = await PlayIntegrity.requestIntegrityToken(nonce);

    const res = await fetch('https://interview-coach2-sooty.vercel.app/api/verify-integrity', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, integrityToken }),
    });
    const data = await res.json();
    return data.eligible === true && typeof data.sessionToken === 'string' ? data.sessionToken : null;
  } catch (e) {
    console.log('Erreur checkTrialEligibility:', e);
    return null;
  }
};

// Ouvre une session payée : « consume » (1 crédit) ou « start » (abonné Pro, sans crédit).
const openPaidSession = async (userId: string, action: 'consume' | 'start') => {
  try {
    const res = await fetch('https://interview-coach2-sooty.vercel.app/api/credits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, action }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && typeof data.sessionToken === 'string') {
      return { ok: true as const, token: data.sessionToken as string };
    }
    const code: string | null = typeof data.error === 'string' ? data.error : null;
    return { ok: false as const, status: res.ok ? 0 : res.status, code };
  } catch {
    return { ok: false as const, status: 0, code: null };
  }
};

  const startInterview = async () => {
    if (checkingEligibility) return;
    // L'ancien jeton n'est plus valable dès qu'on lance un nouvel entretien.
    sessionAuthRef.current = { token: null, userId: null };

    let userId: string;
    try {
      userId = await Purchases.getAppUserID();
    } catch (e) {
      console.log('Erreur getAppUserID:', e);
      Alert.alert('Impossible de démarrer', apiErrorMessage(0));
      return;
    }

    let token: string | null;
    let trial = false;
    setCheckingEligibility(true);
    if (isPro || (credits && credits > 0)) {
      const result = await openPaidSession(userId, isPro ? 'start' : 'consume');
      await fetchCredits();
      setCheckingEligibility(false);
      if (!result.ok) {
        // L'entretien ne démarre pas.
        if (result.code === 'pro_not_active') {
          Alert.alert('Abonnement non reconnu', PRO_NOT_ACTIVE_MESSAGE);
          setScreen('paywall');
        } else if (result.status === 403) {
          Alert.alert('Crédits insuffisants', "Tu n'as plus de crédit pour lancer un entretien.");
          setScreen('paywall');
        } else {
          Alert.alert('Impossible de démarrer', apiErrorMessage(result.status, result.code));
        }
        return;
      }
      token = result.token;
    } else {
      token = await checkTrialEligibility();
      setCheckingEligibility(false);
      if (!token) {
        setScreen('paywall');
        return;
      }
      trial = true;
    }

    sessionAuthRef.current = { token, userId };
    setIsTrialMode(trial);
    setTrialQuestionsUsed(0);

    setScreen('interview');
    setLoading(true);
    setMessages([]);
    setScores([]);
    setQuestionCount(0);
    setHistory([]);
    try {
      const text = await callClaude([{ role: 'user', content: 'Commence.' }], getSystem(), sessionAuthRef.current);
      const aiMsg = { role: 'assistant', content: text };
      setMessages([aiMsg]);
      setHistory([{ role: 'user', content: 'Commence.' }, { role: 'assistant', content: text }]);
      const cleanText = text.replace(/\{[\s\S]*?\}/g, '').trim();
      if (cleanText) speak(cleanText, voiceGender, sessionAuthRef.current);
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(0);
      setMessages([{ role: 'assistant', content: `⚠️ ${apiErrorMessage(err.status, err.code)}` }]);
    }
    setLoading(false);
  };

const sendAnswer = async (overrideText?: string) => {
  const answerText = overrideText ?? input;
  if (!answerText.trim() || loading) return;
  const userMsg = { role: 'user', content: answerText };
    const newMsgs = [...messages, userMsg];
    const newHistory = [...history.map((m: any) => ({ role: m.role, content: m.content })), userMsg];
    setMessages(newMsgs);
    setHistory(newHistory);
    setInput('');
    setLoading(true);
    try {
      const text = await callClaude(newHistory, getSystem(), sessionAuthRef.current);
      let feedback: Feedback | null = null;
      const match = text.match(/\{[\s\S]*\}/);
      if (match) {
        try {
          feedback = JSON.parse(match[0]);
          if (feedback && feedback.score !== undefined) {
            const score = feedback.score;
            setScores(p => [...p, score]);
            setQuestionCount(p => p + 1);
          }
        } catch {}
      }
      const displayText = text.replace(/\{[\s\S]*\}/, '').trim();
      const aiMsg = { role: 'assistant', content: displayText, feedback };
      setMessages([...newMsgs, aiMsg]);
      setHistory([...newHistory, { role: 'assistant', content: text }]);
      if (feedback?.conseil) speak(feedback.conseil + '. ' + (feedback.prochaine_question || ''), voiceGender, sessionAuthRef.current);
      else {
        const cleanText = text.replace(/\{[\s\S]*?\}/g, '').trim();
        if (cleanText) speak(cleanText, voiceGender, sessionAuthRef.current);
      }
      if (isTrialMode && trialQuestionsUsed + 1 >= 3) {
  setTimeout(() => setScreen('paywall'), 500);
} else if (feedback?.fin_entretien || questionCount >= maxQuestions) {
  setTimeout(() => setScreen('results'), 500);
}
if (isTrialMode) setTrialQuestionsUsed(p => p + 1);
    } catch (e) {
      // La réponse reste dans l'historique : elle sera transmise avec la suivante.
      const err = e instanceof ApiError ? e : new ApiError(0);
      setMessages(p => [...p, { role: 'assistant', content: `⚠️ ${apiErrorMessage(err.status, err.code)}` }]);
    }
    setLoading(false);
  };

  const avg = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : 0;
  const scoreColor = (sc: number) => sc >= 75 ? '#22c55e' : sc >= 50 ? '#f59e0b' : '#ef4444';
  const scoreLabel = (sc: number) => sc >= 80 ? 'Excellent' : sc >= 65 ? 'Bon' : sc >= 50 ? 'Correct' : 'À améliorer';

  if (screen === 'home') return (
    <SafeAreaView style={s.container}>
      <View style={s.center}>
        <Text style={s.badge}>IA • Gratuit • Sans inscription</Text>
        <Text style={s.title}>Décroche ton{'\n'}<Text style={s.accent}>prochain job</Text></Text>
        <Text style={s.sub}>Simule un vrai entretien oral avec un recruteur IA. Reçois un feedback précis sur chaque réponse.</Text>
        <TouchableOpacity style={s.btn} onPress={() => setScreen('setup')}>
          <Text style={s.btnText}>Commencer l'entretien →</Text>

        </TouchableOpacity>
        
      </View>
    </SafeAreaView>
  );

  if (screen === 'setup') return (
    <SafeAreaView style={s.container}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: insets.bottom + 24 }}>
          <TouchableOpacity onPress={() => setScreen('home')}><Text style={s.back}>← Retour</Text></TouchableOpacity>
          <Text style={s.title2}>Configure ton entretien</Text>

          <Text style={s.label}>ENTREPRISE</Text>
          <TextInput
            style={s.textField}
            placeholder="Ex: Google, une startup, ma boîte actuelle..."
            placeholderTextColor="#9C8C79"
            value={company || ''}
            onChangeText={setCompany}
          />

          <Text style={s.label}>POSTE VISÉ</Text>
          <TextInput
            style={s.textField}
            placeholder="Ex: Chef de projet marketing"
            placeholderTextColor="#9C8C79"
            value={role}
            onChangeText={setRole}
          />

          <Text style={s.label}>SECTEUR / DOMAINE</Text>
          <TextInput
            style={s.textField}
            placeholder="Ex: Tech, Finance, Commerce..."
            placeholderTextColor="#9C8C79"
            value={sector || ''}
            onChangeText={setSector}
          />

          <Text style={s.label}>NIVEAU D'EXPÉRIENCE</Text>
          <TextInput
            style={s.textField}
            placeholder="Ex: Junior, Confirmé, Senior..."
            placeholderTextColor="#9C8C79"
            value={level || ''}
            onChangeText={setLevel}
          />
          <Text style={s.label}>VOIX DU RECRUTEUR</Text>
<View style={{ flexDirection: 'row', gap: 8, marginBottom: 8 }}>
  <TouchableOpacity
    style={[s.chip, voiceGender === 'homme' && s.chipActive, { flex: 1, alignItems: 'center' }]}
    onPress={() => setVoiceGender('homme')}
  >
    <Text style={[s.chipText, voiceGender === 'homme' && s.chipTextActive]}>👨 Homme</Text>
  </TouchableOpacity>
  <TouchableOpacity
    style={[s.chip, voiceGender === 'femme' && s.chipActive, { flex: 1, alignItems: 'center' }]}
    onPress={() => setVoiceGender('femme')}
  >
    <Text style={[s.chipText, voiceGender === 'femme' && s.chipTextActive]}>👩 Femme</Text>
  </TouchableOpacity>
</View>
<Text style={s.label}>TON CV (optionnel)</Text>
<TextInput
  style={[s.textField, { height: 120, textAlignVertical: 'top' }]}
  placeholder="Colle ici le texte de ton CV pour un entretien plus personnalisé..."
  placeholderTextColor="#9C8C79"
  value={cv}
  onChangeText={setCv}
  multiline
/>

<Text style={s.label}>ANNONCE DU POSTE (optionnel)</Text>
<TextInput
  style={[s.textField, { height: 120, textAlignVertical: 'top' }]}
  placeholder="Colle ici le texte de l'annonce d'embauche..."
  placeholderTextColor="#9C8C79"
  value={jobAd}
  onChangeText={setJobAd}
  multiline
/>
<Text style={[s.label, { textAlign: 'center', marginTop: 8 }]}>
  🎟️ {credits !== null ? credits : '...'} crédit{credits !== 1 ? 's' : ''} restant{credits !== 1 ? 's' : ''}
</Text>
          <TouchableOpacity
            style={[s.btn, { marginTop: 24 }, (!company || !role || !sector || !level) && { opacity: 0.5 }]}
            onPress={startInterview}
            disabled={!company || !role || !sector || !level || checkingEligibility}
          >
            <Text style={s.btnText}>
  {checkingEligibility ? 'Vérification...' : "Démarrer l'entretien →"}
</Text>
          </TouchableOpacity>
          {credits === 0 && !isPro && (
  <TouchableOpacity
    style={[s.btn, { marginTop: 12, backgroundColor: 'rgba(255,255,255,0.08)' }]}
    onPress={() => setScreen('paywall')}
  >
    <Text style={s.btnText}>🎟️ Acheter des crédits</Text>
  </TouchableOpacity>
)}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );

  if (screen === 'interview') return (
    <SafeAreaView style={s.container}>
      <View style={s.header}>
        <Text style={s.headerTitle}>{company} · {role}</Text>
        <Text style={s.headerSub}>
  {isTrialMode
    ? `🎁 Essai gratuit • Question ${trialQuestionsUsed + 1}/3`
    : `${questionCount}/${maxQuestions}${scores.length > 0 ? ` · Moy. ${avg}/100` : ''}`}
</Text>
      </View>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <ScrollView ref={scrollRef} style={{ flex: 1 }} contentContainerStyle={{ padding: 16 }}>
          {messages.map((msg, i) => {
            const isAI = msg.role === 'assistant';
            const displayText = msg.content.replace(/```json[\s\S]*?```/g, '').replace(/```[\s\S]*?```/g, '').trim();
            const fb = msg.feedback;
            return (
              <View key={i} style={{ marginBottom: 16 }}>
                {isAI ? (
                  <View>
                    {displayText ? <View style={s.aiBubble}><Text style={s.aiText}>{displayText}</Text></View> : null}
                    {fb?.score !== undefined && (
                      <View style={s.fbCard}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 8 }}>
                          <Text style={[s.scoreNum, { color: scoreColor(fb.score) }]}>{fb.score}</Text>
                          <Text style={[s.scoreLabel, { color: scoreColor(fb.score) }]}>{scoreLabel(fb.score)}</Text>
                        </View>
                        {fb.points_forts?.length > 0 && <><Text style={s.fbTitle}>✓ Points forts</Text>{fb.points_forts.map((p: string, idx: number) => <Text key={idx} style={s.fbItem}>• {p}</Text>)}</>}
                        {fb.points_amelioration?.length > 0 && <><Text style={[s.fbTitle, { color: '#f59e0b' }]}>△ À améliorer</Text>{fb.points_amelioration.map((p: string, idx: number) => <Text key={idx} style={s.fbItem}>• {p}</Text>)}</>}
                        {fb.vocabulaire && <View style={[s.conseilBox, { marginTop: 8 }]}><Text style={s.conseilText}>📝 {fb.vocabulaire}</Text></View>}
                        {fb.conseil && <View style={s.conseilBox}><Text style={s.conseilText}>💡 {fb.conseil}</Text></View>}
                        {fb.prochaine_question && <View style={[s.aiBubble, { marginTop: 8 }]}><Text style={s.aiText}>{fb.prochaine_question}</Text></View>}
                      </View>
                    )}
                  </View>
                ) : (
                  <View style={s.userBubble}><Text style={s.userText}>{msg.content}</Text></View>
                )}
              </View>
            );
          })}
          {isRecording && (
            <View style={[s.userBubble, { opacity: 0.6, marginBottom: 16 }]}>
              <Text style={s.userText}>{input || '🎙️ Je t\'écoute…'}</Text>
            </View>
          )}
          {loading && <ActivityIndicator color="#E8552E" style={{ marginTop: 8 }} />}
        </ScrollView>
<View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 12, paddingTop: 8, paddingBottom: insets.bottom + 8 }}>
  <TouchableOpacity
    style={[s.micBtn, isRecording && s.micActive]}
    onPress={isRecording ? stopRecording : startRecording}
    disabled={loading}
  >
    <Text style={{ fontSize: 20 }}>{isRecording ? '■' : '🎤'}</Text>
  </TouchableOpacity>

  <View style={{ flexDirection: 'row', gap: 12 }}>
    <TouchableOpacity onPress={startInterview}>
      <Text style={{ fontSize: 20 }}>🔄</Text>
    </TouchableOpacity>
    <TouchableOpacity
      onPress={() =>
        Alert.alert(
          "Terminer l'entretien ?",
          "Tu vas voir ton résultat final. Tu ne pourras plus continuer cet entretien.",
          [
            { text: 'Annuler', style: 'cancel' },
            { text: 'Terminer', style: 'destructive', onPress: () => setScreen('results') },
          ]
        )
      }
    >
      <Text style={{ fontSize: 20 }}>🏁</Text>
    </TouchableOpacity>
  </View>
</View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
if (screen === 'paywall') return (
  <SafeAreaView style={s.container}>
    <View style={{ flex: 1, padding: 24, justifyContent: 'center' }}>
      <Text style={s.title2}>🎟️ Recharger tes crédits</Text>
      <Text style={[s.sub, { marginBottom: 24 }]}>
        Choisis une offre pour continuer tes entretiens
      </Text>

      <TouchableOpacity
        style={s.waiverRow}
        onPress={() => setWaiverAccepted((v) => !v)}
        disabled={purchasing}
        accessibilityRole="checkbox"
        accessibilityState={{ checked: waiverAccepted, disabled: purchasing }}
      >
        <View style={[s.checkbox, waiverAccepted && s.checkboxChecked]}>
          {waiverAccepted && <Text style={s.checkboxMark}>✓</Text>}
        </View>
        <Text style={s.waiverText}>
          Je demande l&apos;accès immédiat à mes entretiens et je reconnais perdre mon droit de rétractation dès qu&apos;ils sont disponibles.
        </Text>
      </TouchableOpacity>
      <TouchableOpacity onPress={() => Linking.openURL(TERMS_URL)} accessibilityRole="link">
        <Text style={s.termsLink}>Conditions d&apos;utilisation</Text>
      </TouchableOpacity>

      {purchaseStatus && (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 16 }}>
          <ActivityIndicator color="#E8552E" />
          <Text style={s.sub}>{purchaseStatus}</Text>
        </View>
      )}

      <TouchableOpacity
  style={[s.btn, { marginBottom: 12 }, purchaseDisabled && { opacity: 0.5 }]}
  disabled={purchaseDisabled}
  onPress={() => buyPack('custom')}
>
  <Text style={s.btnText}>Pack Découverte — 3 entretiens (4,99€)</Text>
</TouchableOpacity>

<TouchableOpacity
  style={[s.btn, { marginBottom: 12 }, purchaseDisabled && { opacity: 0.5 }]}
  disabled={purchaseDisabled}
  onPress={() => buyPack('custom2')}
>
  <Text style={s.btnText}>Pack Sérénité — 8 entretiens (9,99€)</Text>
</TouchableOpacity>

<TouchableOpacity
  style={[s.btn, { marginBottom: 16 }, purchaseDisabled && { opacity: 0.5 }]}
  disabled={purchaseDisabled}
  onPress={buySubscription}
>
  <Text style={s.btnText}>Abonnement Pro — Illimité (19,99€/mois)</Text>
</TouchableOpacity>

      <TouchableOpacity onPress={restorePurchases} disabled={purchasing} style={{ alignSelf: 'center', marginBottom: 24 }}>
        <Text style={[s.restoreLink, purchasing && { opacity: 0.5 }]}>Restaurer mes achats</Text>
      </TouchableOpacity>


      <TouchableOpacity onPress={() => setScreen('home')} disabled={purchasing}>
        <Text style={s.back}>← Retour</Text>
      </TouchableOpacity>

      {supportId && (
        <Text style={s.supportId} selectable>
          ID support : {supportId}
        </Text>
      )}
    </View>
  </SafeAreaView>
);

  return (
    <SafeAreaView style={s.container}>
      <View style={s.center}>
        <Text style={{ fontSize: 48, marginBottom: 16 }}>{avg >= 75 ? '🏆' : avg >= 50 ? '📈' : '💪'}</Text>
        <Text style={s.title2}>Résultat final</Text>
        <Text style={s.sub}>{company} · {role}</Text>
        <View style={s.scoreCircle}>
          <Text style={[s.bigScore, { color: scoreColor(avg) }]}>{avg}</Text>
          <Text style={[s.scoreLabel, { color: scoreColor(avg), fontSize: 18 }]}>{scoreLabel(avg)}</Text>
          <Text style={{ color: '#8A7A68', fontSize: 13 }}>sur {scores.length} questions</Text>
        </View>
        <View style={{ flexDirection: 'row', gap: 12, width: '100%' }}>
          <TouchableOpacity style={[s.btn, { flex: 1, backgroundColor: 'rgba(255,255,255,0.05)' }]} onPress={startInterview}><Text style={s.btnText}>🔄 Recommencer</Text></TouchableOpacity>
          <TouchableOpacity style={[s.btn, { flex: 1 }]} onPress={() => setScreen('home')}><Text style={s.btnText}>Nouvel entretien</Text></TouchableOpacity>
        </View>
      </View>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  chip: { backgroundColor: 'rgba(255,255,255,0.04)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.08)', borderRadius: 10, paddingHorizontal: 14, paddingVertical: 10 },
chipActive: { backgroundColor: 'rgba(232,85,46,0.2)', borderColor: '#E8552E' },
chipText: { color: '#B9AC9C', fontSize: 14 },
chipTextActive: { color: '#FFB37A', fontWeight: '600' },
  container: { flex: 1, backgroundColor: '#1A140F' },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24 },
  badge: { color: '#F2A65A', fontSize: 12, fontWeight: '700', letterSpacing: 1, textTransform: 'uppercase', marginBottom: 16 },
  title: { fontSize: 36, fontWeight: '800', color: '#fff', textAlign: 'center', marginBottom: 16, lineHeight: 42 },
  title2: { fontSize: 28, fontWeight: '800', color: '#fff', marginBottom: 8 },
  accent: { color: '#F2A65A' },
  sub: { color: '#B9AC9C', fontSize: 16, textAlign: 'center', lineHeight: 24, marginBottom: 40 },
  btn: { backgroundColor: '#E8552E', borderRadius: 14, padding: 16, alignItems: 'center', marginTop: 8 },
  btnOff: { backgroundColor: 'rgba(232,85,46,0.2)' },
  btnText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  back: { color: '#9C8C79', fontSize: 14, marginBottom: 24 },
  waiverRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, marginBottom: 8 },
  checkbox: { width: 22, height: 22, borderRadius: 6, borderWidth: 2, borderColor: '#9C8C79', alignItems: 'center', justifyContent: 'center', marginTop: 2 },
  checkboxChecked: { backgroundColor: '#E8552E', borderColor: '#E8552E' },
  checkboxMark: { color: '#fff', fontSize: 14, fontWeight: '800', lineHeight: 16 },
  waiverText: { flex: 1, color: '#B9AC9C', fontSize: 14, lineHeight: 20 },
  supportId: { color: '#6F6253', fontSize: 11, textAlign: 'center' },
  restoreLink: { color: '#9C8C79', fontSize: 14, textDecorationLine: 'underline' },
  termsLink: { color: '#F2A65A', fontSize: 14, textDecorationLine: 'underline', marginLeft: 34, marginBottom: 20 },
  label: { color: '#B9AC9C', fontSize: 12, fontWeight: '700', letterSpacing: 1, textTransform: 'uppercase', marginBottom: 8, marginTop: 16 },
  textField: { backgroundColor: 'rgba(255,255,255,0.05)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.1)', borderRadius: 8, padding: 12, color: '#fff', fontSize: 15, marginBottom: 16 },
  header: { padding: 16, borderBottomWidth: 1, borderBottomColor: 'rgba(255,255,255,0.06)' },
  headerTitle: { color: '#fff', fontSize: 15, fontWeight: '600' },
  headerSub: { color: '#9C8C79', fontSize: 12, marginTop: 2 },
  aiBubble: { backgroundColor: 'rgba(255,255,255,0.05)', borderRadius: 14, padding: 14, marginBottom: 8, maxWidth: '90%' },
  aiText: { color: '#EDE6DD', fontSize: 15, lineHeight: 22 },
  userBubble: { backgroundColor: 'rgba(232,85,46,0.25)', borderRadius: 14, padding: 14, alignSelf: 'flex-end', maxWidth: '85%' },
  userText: { color: '#EDE6DD', fontSize: 15, lineHeight: 22 },
  fbCard: { backgroundColor: 'rgba(232,85,46,0.08)', borderWidth: 1, borderColor: 'rgba(232,85,46,0.2)', borderRadius: 14, padding: 14, marginTop: 8 },
  scoreNum: { fontSize: 36, fontWeight: '900', marginRight: 12 },
  scoreLabel: { fontSize: 15, fontWeight: '700' },
  fbTitle: { color: '#22c55e', fontSize: 12, fontWeight: '700', textTransform: 'uppercase', marginBottom: 4, marginTop: 8 },
  fbItem: { color: '#B9AC9C', fontSize: 13, lineHeight: 20, marginBottom: 2 },
  conseilBox: { backgroundColor: 'rgba(232,85,46,0.1)', borderRadius: 8, padding: 10, marginTop: 8 },
  conseilText: { color: '#FFB37A', fontSize: 13, lineHeight: 20, fontStyle: 'italic' },
  inputBar: { flexDirection: 'row', padding: 12, borderTopWidth: 1, borderTopColor: 'rgba(255,255,255,0.08)', alignItems: 'center', gap: 8 },
  textInput: { flex: 1, backgroundColor: 'rgba(255,255,255,0.05)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.1)', borderRadius: 12, padding: 10, color: '#fff', maxHeight: 100 },
  sendBtn: { backgroundColor: '#E8552E', borderRadius: 12, width: 44, height: 44, justifyContent: 'center', alignItems: 'center' },
  sendOff: { backgroundColor: 'rgba(232,85,46,0.2)' },
  sendIcon: { color: '#fff', fontSize: 20, fontWeight: '700' },
  micBtn: { backgroundColor: 'rgba(255,255,255,0.08)', borderRadius: 12, width: 44, height: 44, justifyContent: 'center', alignItems: 'center' },
  micActive: { backgroundColor: 'rgba(239,68,68,0.3)', borderWidth: 1, borderColor: '#ef4444' },
  scoreCircle: { alignItems: 'center', backgroundColor: 'rgba(232,85,46,0.1)', borderWidth: 1, borderColor: 'rgba(232,85,46,0.3)', borderRadius: 100, width: 220, height: 220, justifyContent: 'center', marginBottom: 32, marginTop: 16 },
  bigScore: { fontSize: 72, fontWeight: '900', lineHeight: 80 },
});
