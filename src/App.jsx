import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createWorker } from 'tesseract.js';
import { supabase } from './supabaseClient';
import bbLogo from './assets/bblogo.png';
import { CATEGORIES, WORKLOAD_WEIGHTS } from './lib/config.js';
import { calculateBuildTotal, getEffectiveItemPrice, isPrebundledKit } from './lib/pricing.js';
import { calculateRigWattage, getPsuProfile } from './lib/power.js';
import {
  calculateCompatibilityScore,
  evaluateBottleneckBalance,
  getVerificationCoverage,
} from './lib/scoring.js';
import { evaluateBuildRules } from './lib/compat.js';
import { parseRam } from './lib/ram.js';
import { runSmartBuildAssistant } from './lib/autobuilder.js';
import { prepareOcrImagePasses } from './lib/imagePrep.js';
import {
  cleanOcrText,
  levenshteinDistance,
  matchOcrTextToCatalog,
  applyInStockOcrMatches,
} from './lib/ocr.js';
import {
  detectPartFormFactor,
  getBrandsForCategory,
  getFormFactorsForCategory,
  getCategoryCounts,
  filterAndSortCatalogProducts,
} from './lib/catalog.js';
import {
  buildQuotationPayload,
  buildQuotationHtmlDocument,
} from './lib/quotation.js';
import {
  normalizeSavedBuildRecord,
  validatePreorderInput,
  buildPreorderRequestPayload,
} from './lib/orders.js';
import {
  buildAdminInsertPayload,
  buildAdminUpdatePayload,
  filterAdminRecords,
  normalizeDssRules,
} from './lib/admin.js';
import {
  createCustomOwnedPart,
  getCustomBuildSummary,
  getItemDisplayStatus,
} from './lib/customParts.js';
import {
  buildDiagnosticIssues,
  buildSystemRecommendation,
  evaluatePerformanceTier,
} from './lib/diagnostics.js';
import {
  buildSlotManifestRows,
  computePowerDisplayMetrics,
} from './lib/buildSummary.js';
import {
  buildUnifiedUpgradeRows,
  getUpgradeMissingCoreLabels,
  buildNextUpgradeNotes,
} from './lib/upgradeAdvisor.js';
import { getRuleChipMeta } from './lib/ruleDisplay.js';
import { RULE_CATALOG } from './lib/ruleCatalog.js';

const ACTIVE_TABLE = 'bytebuild_current_inventory';
const PREORDER_TABLE = 'bytebuild_preorder_inventory';
const REFERENCE_TABLE = 'bytebuild_reference_parts';
const DSS_SETTINGS_TABLE = 'bytebuild_dss_settings';
const ADMIN_PIN = String(import.meta.env.VITE_ADMIN_PIN || '').trim();

const ADMIN_EMAILS = [
  'admin@bytebuild.ph',
  'kenneth@bytebuild.ph',
];

const INITIAL_BUILD = CATEGORIES.reduce((acc, cat) => {
  acc[cat] = null;
  return acc;
}, {});

const INITIAL_EXISTING_PC = { ...INITIAL_BUILD };

const DEFAULT_DSS_RULES = {
  psuBufferWatts: 120,
  minRecommendedRamGB: 16,
  minStorageCapacityGB: 500,
  maxAllowedTierGap: 2,
  gamingGpuWeight: WORKLOAD_WEIGHTS?.Gaming?.['Video Cards'] ?? 36,
  gamingCpuWeight: WORKLOAD_WEIGHTS?.Gaming?.Processors ?? 21,
  creatorGpuWeight: WORKLOAD_WEIGHTS?.['Content Creation']?.['Video Cards'] ?? 29,
  creatorCpuWeight: WORKLOAD_WEIGHTS?.['Content Creation']?.Processors ?? 27,
};

const PRIVACY_NOTICE_TEXT =
  'We collect your name, contact number, email, and build configuration solely to prepare quotations, process pre-order allocations, and assist with hardware builds. Only ByteBuild shop staff view submitted requests, handled in accordance with the Data Privacy Act of 2012 (RA 10173). To request deletion of your data, contact the shop directly via our official support channel.';

const normalizeText = (value) => String(value || '').trim().toLowerCase();

const peso = (value) =>
  `\u20B1${Number(value || 0).toLocaleString(undefined, {
    maximumFractionDigits: 0,
  })}`;

const getCategoryLabel = (category) => {
  if (category === 'Video Cards') return 'Graphics Cards';
  if (category === 'Power Supplies') return 'Power Supply';
  if (category === 'CPU Coolers') return 'CPU Cooler';
  return category;
};

const sanitizeHttpsUrl = (rawUrl) => {
  const trimmed = String(rawUrl || '').trim().slice(0, 500);
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return parsed.toString().slice(0, 500);
    }
  } catch {
    return null;
  }
  return null;
};

const getPartLearnMoreHref = (product) => {
  const directUrl = sanitizeHttpsUrl(product?.product_url);
  if (directUrl) return directUrl;
  const brand = String(product?.brand || '').trim();
  const model = String(product?.name || product?.model || '').trim();
  const query = [brand, model, 'official'].filter(Boolean).join(' ');
  return `https://www.google.com/search?q=${encodeURIComponent(query)}`;
};

const getPartImagesHref = (product) => {
  const brand = String(product?.brand || '').trim();
  const model = String(product?.name || product?.model || '').trim();
  const query = [brand, model].filter(Boolean).join(' ');
  return `https://www.google.com/search?tbm=isch&q=${encodeURIComponent(query)}`;
};

const getRamSummary = (part, stickCount = 2) => {
  if (!part) {
    return { stickCount: 0, perStickCapacity: 0, totalCapacity: 0, isKit: false, totalPrice: 0 };
  }
  const parsed = parseRam(part, stickCount);
  return {
    stickCount: parsed.stickCount,
    perStickCapacity: parsed.perStickCapacity,
    totalCapacity: parsed.totalCapacity,
    isKit: parsed.isKit,
    totalPrice: getEffectiveItemPrice('Memory', part, stickCount),
  };
};

function CategoryLineIcon({ category, className = 'w-8 h-8' }) {
  const cat = normalizeText(category);
  const sharedProps = {
    className,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'var(--link)',
    strokeWidth: 1.3,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  };

  if (cat === 'processors') {
    return (
      <svg {...sharedProps}>
        <rect x="6" y="6" width="12" height="12" rx="1.5" />
        <rect x="9.5" y="9.5" width="5" height="5" />
        <path d="M9 3v3M12 3v3M15 3v3M9 18v3M12 18v3M15 18v3M3 9h3M3 12h3M3 15h3M18 9h3M18 12h3M18 15h3" />
      </svg>
    );
  }
  if (cat === 'motherboards') {
    return (
      <svg {...sharedProps}>
        <rect x="4" y="3" width="16" height="18" rx="1.5" />
        <rect x="7" y="6" width="5" height="5" />
        <path d="M15 6h2M15 9h2M15 12h2M7 15h10M7 18h6" />
      </svg>
    );
  }
  if (cat === 'memory') {
    return (
      <svg {...sharedProps}>
        <rect x="3" y="7" width="18" height="8" rx="1.2" />
        <path d="M6 15v2M9 15v2M12 15v2M15 15v2M18 15v2M6.5 10h2M11 10h2M15.5 10h2" />
      </svg>
    );
  }
  if (cat === 'storage' || cat === 'hard drives') {
    return (
      <svg {...sharedProps}>
        <rect x="4" y="5" width="16" height="14" rx="1.5" />
        <path d="M4 13h16" />
        <circle cx="8" cy="16" r="0.8" />
        <path d="M12 16h5" />
      </svg>
    );
  }
  if (cat === 'video cards') {
    return (
      <svg {...sharedProps}>
        <rect x="3" y="6" width="18" height="11" rx="1.5" />
        <circle cx="9" cy="11.5" r="2.6" />
        <circle cx="16" cy="11.5" r="2.6" />
        <path d="M3 9H1.5M5 17v2h4v-2" />
      </svg>
    );
  }
  if (cat === 'power supplies') {
    return (
      <svg {...sharedProps}>
        <rect x="3" y="5" width="18" height="14" rx="1.5" />
        <circle cx="10" cy="12" r="4" />
        <path d="M17 9v2M17 13v2" />
      </svg>
    );
  }
  if (cat === 'cpu coolers') {
    return (
      <svg {...sharedProps}>
        <circle cx="12" cy="12" r="8" />
        <circle cx="12" cy="12" r="2.2" />
        <path d="M12 4c2.2 1.5 2.5 4.2 1 5.8M20 12c-1.5 2.2-4.2 2.5-5.8 1M12 20c-2.2-1.5-2.5-4.2-1-5.8M4 12c1.5-2.2 4.2-2.5 5.8-1" />
      </svg>
    );
  }
  return (
    <svg {...sharedProps}>
      <rect x="6" y="3" width="12" height="18" rx="1.5" />
      <path d="M6 7h12M9 11h6M9 15h3" />
    </svg>
  );
}

function ByteBuildGlobalStyles({ themeMode }) {
  const isDay = themeMode === 'day';
  return (
    <style>{`
      :root {
        color-scheme: ${isDay ? 'light' : 'dark'};
        --bg: ${isDay ? '#f4f6fa' : '#0b0f19'};
        --panel: ${isDay ? '#ffffff' : '#111827'};
        --panel-header: ${isDay ? 'rgba(255, 255, 255, 0.92)' : 'rgba(17, 24, 39, 0.92)'};
        --line: ${isDay ? '#d8e0ec' : '#1f293d'};
        --card-hover: ${isDay ? '#7ea3e8' : '#2c4a8f'};
        --icon-bg: ${isDay ? '#eef2f9' : '#0d1320'};
        --icon-dash: ${isDay ? '#b8c7df' : '#2b3650'};
        --accent: #155dfd;
        --link: ${isDay ? '#155dfd' : '#50a2ff'};
        --ok: ${isDay ? '#177a52' : '#22a06b'};
        --ok-bg: ${isDay ? 'rgba(23, 122, 82, 0.12)' : 'rgba(34, 160, 107, 0.16)'};
        --ink: ${isDay ? '#0f172a' : '#e6ebf5'};
        --mute: ${isDay ? '#4f5d75' : '#8a95ab'};
        --warm: ${isDay ? '#9a6b1e' : '#c9a66b'};
        --warm-bg: ${isDay ? 'rgba(154, 107, 30, 0.10)' : 'rgba(201, 166, 107, 0.12)'};
        --fail: ${isDay ? '#a8473c' : '#c07a6e'};
        --fail-bg: ${isDay ? 'rgba(168, 71, 60, 0.10)' : 'rgba(192, 122, 110, 0.12)'};
        --unknown: ${isDay ? '#4f5d75' : '#8a95ab'};
        --grid-line: ${isDay ? 'rgba(216, 224, 236, 0.7)' : 'rgba(31, 41, 61, 0.55)'};
      }
      html, body, #root {
        min-height: 100%;
        height: auto;
        overflow-x: hidden;
        overflow-y: auto;
        margin: 0;
        background-color: var(--bg) !important;
        color: var(--ink);
        font-family: ui-sans-serif, system-ui, "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, Arial, sans-serif;
        font-size: 15px;
        line-height: 1.5;
      }
      *, *::before, *::after {
        box-sizing: border-box;
      }
      button, a, input, select, textarea {
        transition: border-color 150ms ease, opacity 150ms ease;
      }
      @media (prefers-reduced-motion: reduce) {
        *, *::before, *::after {
          transition-duration: 0ms !important;
          animation-duration: 0ms !important;
          scroll-behavior: auto !important;
        }
      }
      input, select, textarea {
        color-scheme: ${isDay ? 'light' : 'dark'};
      }
      @keyframes bbWindowEnter {
        from {
          opacity: 0;
          transform: translateY(6px);
        }
        to {
          opacity: 1;
          transform: translateY(0);
        }
      }
      .bb-window-enter {
        animation: bbWindowEnter 180ms ease-out both;
      }
      .bb-grid-backdrop {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 0;
        background-color: transparent;
        background-image:
          linear-gradient(to right, var(--grid-line) 1px, transparent 1px),
          linear-gradient(to bottom, var(--grid-line) 1px, transparent 1px);
        background-size: 48px 48px;
        -webkit-mask-image: radial-gradient(ellipse 75% 70% at 50% 25%, #000 35%, transparent 100%);
        mask-image: radial-gradient(ellipse 75% 70% at 50% 25%, #000 35%, transparent 100%);
      }
      .bb-shell {
        max-width: 1180px;
        width: 100%;
        margin-left: auto;
        margin-right: auto;
        padding-left: 16px;
        padding-right: 16px;
      }
      @media (min-width: 640px) {
        .bb-shell {
          padding-left: 28px;
          padding-right: 28px;
        }
      }
      .bb-safe-top {
        padding-top: env(safe-area-inset-top, 0px);
      }
      .bb-safe-bottom {
        padding-bottom: max(16px, env(safe-area-inset-bottom, 0px));
      }
      .font-mono-tabular {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
        font-variant-numeric: tabular-nums;
      }
      .no-scrollbar::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }
      .no-scrollbar { -ms-overflow-style: none !important; scrollbar-width: none !important; }
      @media print {
        @page { size: A4 portrait; margin: 12mm 15mm; }
        body, html, #root { background: #ffffff !important; color: #0f172a !important; font-size: 9pt !important; }
        .bb-grid-backdrop, header, footer, nav, button, input, select, .print\\:hidden, .mobile-bottom-bar { display: none !important; }
        #printable-quotation { display: block !important; position: static !important; width: 100% !important; background: #ffffff !important; color: #0f172a !important; }
      }
    `}</style>
  );
}

export default function App() {
  const [themeMode, setThemeMode] = useState(() => {
    try {
      const saved = localStorage.getItem('bytebuild_theme');
      return saved === 'day' ? 'day' : 'night';
    } catch {
      return 'night';
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('bytebuild_theme', themeMode);
    } catch {
      // ignore storage errors
    }
  }, [themeMode]);

  const [activePage, setActivePage] = useState('home');
  const [activeProducts, setActiveProducts] = useState([]);
  const [preorderProducts, setPreorderProducts] = useState([]);
  const [referenceParts, setReferenceParts] = useState([]);
  const [inventoryMode, setInventoryMode] = useState('active');
  const [upgradeMode, setUpgradeMode] = useState('reference');
  const [activeTab, setActiveTab] = useState('Processors');

  const [realtimeConnected, setRealtimeConnected] = useState(false);
  const [offlineMode, setOfflineMode] = useState(false);
  const [bannerNotice, setBannerNotice] = useState(null);
  const [settingsNotice, setSettingsNotice] = useState('');
  const [privacyModalOpen, setPrivacyModalOpen] = useState(false);
  const [quotationModalOpen, setQuotationModalOpen] = useState(false);

  const [buildFocused, setBuildFocused] = useState(false);
  const [upgradeFocused, setUpgradeFocused] = useState(false);
  const [showUnknownRules, setShowUnknownRules] = useState(false);
  const [showRuleCatalogPanel, setShowRuleCatalogPanel] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [selectedBrand, setSelectedBrand] = useState('All');
  const [selectedFormFactor, setSelectedFormFactor] = useState('All');
  const [minPrice, setMinPrice] = useState('');
  const [maxPrice, setMaxPrice] = useState('');
  const [sortBy, setSortBy] = useState('price-asc');
  const [showSoldOut, setShowSoldOut] = useState(false);

  const [overclockEnabled, setOverclockEnabled] = useState(false);
  const [powerDisplayView, setPowerDisplayView] = useState('load');
  const [assistantBudget, setAssistantBudget] = useState(40000);
  const [assistantProfile, setAssistantProfile] = useState('Gaming');
  const [platformPreference, setPlatformPreference] = useState('auto');
  const [buildVariationCount, setBuildVariationCount] = useState(0);
  const [assistantStatus, setAssistantStatus] = useState('');

  const [dssRules, setDssRules] = useState(() => {
    try {
      const saved = localStorage.getItem('bytebuild_dss_rules');
      return normalizeDssRules(saved ? JSON.parse(saved) : {}, DEFAULT_DSS_RULES);
    } catch {
      return DEFAULT_DSS_RULES;
    }
  });

  const [selectedBuild, setSelectedBuild] = useState(INITIAL_BUILD);
  const [existingPc, setExistingPc] = useState(INITIAL_EXISTING_PC);
  const [loading, setLoading] = useState(true);
  const [selectedProduct, setSelectedProduct] = useState(null);
  const [showMobileDrawer, setShowMobileDrawer] = useState(false);

  const [existingRamCount, setExistingRamCount] = useState(2);
  const [selectedRamCount, setSelectedRamCount] = useState(2);

  const [customModalOpen, setCustomModalOpen] = useState(false);
  const [customPartForm, setCustomPartForm] = useState({
    category: 'Processors',
    name: '',
    brand: 'Custom',
    price: '',
    socket: '',
    memory_type: '',
    form_factor: '',
    wattage: '',
    specs: '',
    specs_url: '',
  });

  const [ocrText, setOcrText] = useState('');
  const [ocrLoading, setOcrLoading] = useState(false);
  const [ocrProgress, setOcrProgress] = useState('');
  const [ocrError, setOcrError] = useState('');
  const [ocrScanResults, setOcrScanResults] = useState([]);
  const [showRawOcrText, setShowRawOcrText] = useState(false);

  const [ocrLabTruth, setOcrLabTruth] = useState('');
  const [ocrLabOutput, setOcrLabOutput] = useState('');
  const [ocrLabMetrics, setOcrLabMetrics] = useState(null);
  const [ocrLabRunning, setOcrLabRunning] = useState(false);

  const ocrWorkerRef = useRef(null);
  const focusViewRef = useRef(null);
  const refreshInventoryRef = useRef(null);
  const refreshAdminLogsRef = useRef(null);
  const [compareCategory, setCompareCategory] = useState('Video Cards');
  const [selectedRuleId, setSelectedRuleId] = useState(null);

  const [printReferenceId] = useState(() => Math.floor(100000 + Math.random() * 900000));
  const [printDateString] = useState(() =>
    new Date().toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' })
  );

  const [currentUser, setCurrentUser] = useState(null);
  const [authMode, setAuthMode] = useState('login');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState('');
  const [forgotEmailSent, setForgotEmailSent] = useState(false);

  const [savedBuilds, setSavedBuilds] = useState([]);
  const [savingBuild, setSavingBuild] = useState(false);
  const [saveConsentChecked, setSaveConsentChecked] = useState(false);
  const [exportingQuote, setExportingQuote] = useState(false);
  const [quoteConsentChecked, setQuoteConsentChecked] = useState(false);

  const [preorderModalItem, setPreorderModalItem] = useState(null);
  const [, setUserPreorders] = useState([]);
  const [preorderForm, setPreorderForm] = useState({
    customer_name: '',
    contact_number: '',
    email: '',
    consent: false,
  });
  const [preorderSubmitting, setPreorderSubmitting] = useState(false);

  const [adminUnlocked, setAdminUnlocked] = useState(false);
  const [adminPinInput, setAdminPinInput] = useState('');
  const [adminSection, setAdminSection] = useState('catalog');
  const [adminTableSource, setAdminTableSource] = useState('active');
  const [adminCategoryFilter, setAdminCategoryFilter] = useState('All');
  const [adminSearch, setAdminSearch] = useState('');
  const [adminQuotations, setAdminQuotations] = useState([]);
  const [adminAllPreorders, setAdminAllPreorders] = useState([]);
  const [adminSaving, setAdminSaving] = useState(false);
  const [editingItem, setEditingItem] = useState(null);
  const [newItemForm, setNewItemForm] = useState({
    name: '',
    brand: '',
    category: 'Processors',
    price: '',
    stock_status: 'In Stock',
    socket: '',
    memory_type: '',
    form_factor: '',
    psu_tier: '',
    hardware_score: 78,
    specs: '',
    product_url: '',
  });

  const showNotice = useCallback((type, message, onRetry = null) => {
    setBannerNotice({ type, message, onRetry });
  }, []);

  const isAdminAccount = useMemo(() => {
    if (!currentUser?.email) return false;
    return ADMIN_EMAILS.includes(currentUser.email.toLowerCase());
  }, [currentUser]);

  const canAccessAdmin = useMemo(() => {
    if (!ADMIN_PIN) return isAdminAccount;
    return isAdminAccount || adminUnlocked;
  }, [isAdminAccount, adminUnlocked]);

  useEffect(() => {
    return () => {
      if (ocrWorkerRef.current) {
        ocrWorkerRef.current.terminate().catch(() => {});
        ocrWorkerRef.current = null;
      }
    };
  }, []);

  const getOrCreateOcrWorker = useCallback(async (onProgress) => {
    if (!ocrWorkerRef.current) {
      ocrWorkerRef.current = await createWorker('eng', 1, {
        logger: (m) => {
          if (typeof onProgress === 'function') onProgress(m);
        },
      });
    }
    return ocrWorkerRef.current;
  }, []);

  const loadDssSettingsFromSupabase = useCallback(async () => {
    try {
      const { data, error } = await supabase
        .from(DSS_SETTINGS_TABLE)
        .select('settings')
        .eq('id', 1)
        .maybeSingle();
      if (error) throw error;
      if (data?.settings) {
        const normalized = normalizeDssRules(data.settings, DEFAULT_DSS_RULES);
        setDssRules(normalized);
        localStorage.setItem('bytebuild_dss_rules', JSON.stringify(normalized));
        setSettingsNotice('');
        return;
      }
      setSettingsNotice('Using local settings (shared settings unavailable)');
    } catch {
      try {
        const saved = localStorage.getItem('bytebuild_dss_rules');
        if (saved) setDssRules(normalizeDssRules(JSON.parse(saved), DEFAULT_DSS_RULES));
      } catch {
        setDssRules(DEFAULT_DSS_RULES);
      }
      setSettingsNotice('Using local settings (shared settings unavailable)');
    }
  }, []);

  const refreshInventoryNow = useCallback(async () => {
    async function fetchAllRows(tableName) {
      let allRows = [];
      let from = 0;
      const pageSize = 1000;
      while (true) {
        const { data, error } = await supabase
          .from(tableName)
          .select('*')
          .order('category', { ascending: true })
          .order('name', { ascending: true })
          .range(from, from + pageSize - 1);
        if (error) throw error;
        const rows = data || [];
        allRows = [...allRows, ...rows];
        if (rows.length < pageSize) break;
        from += pageSize;
      }
      return allRows;
    }

    try {
      const [activeRows, preorderRows, referenceRows] = await Promise.all([
        fetchAllRows(ACTIVE_TABLE),
        fetchAllRows(PREORDER_TABLE),
        fetchAllRows(REFERENCE_TABLE),
      ]);
      setActiveProducts(activeRows);
      setPreorderProducts(preorderRows);
      setReferenceParts(referenceRows);
      setOfflineMode(false);
      setBannerNotice(null);
    } catch (err) {
      setOfflineMode(true);
      showNotice(
        'error',
        `Inventory sync failed (${err.message}). Offline / using cached data.`,
        () => refreshInventoryRef.current?.()
      );
    }
  }, [showNotice]);

  const refreshAdminLogsNow = useCallback(async () => {
    try {
      const { data: quotes, error: qErr } = await supabase
        .from('bytebuild_quotations')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(50);
      if (qErr) throw qErr;
      if (quotes) setAdminQuotations(quotes);
    } catch (err) {
      showNotice('error', `Could not load quotations: ${err.message}`, () =>
        refreshAdminLogsRef.current?.()
      );
    }

    try {
      const { data: preorders, error: pErr } = await supabase
        .from('bytebuild_preorder_requests')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(50);
      if (pErr) throw pErr;
      if (preorders) setAdminAllPreorders(preorders);
    } catch (err) {
      showNotice('error', `Could not load pre-orders: ${err.message}`, () =>
        refreshAdminLogsRef.current?.()
      );
    }
  }, [showNotice]);

  useEffect(() => {
    refreshInventoryRef.current = refreshInventoryNow;
    refreshAdminLogsRef.current = refreshAdminLogsNow;
  }, [refreshInventoryNow, refreshAdminLogsNow]);

  useEffect(() => {
    if ((buildFocused || upgradeFocused) && focusViewRef.current) {
      focusViewRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [buildFocused, upgradeFocused]);

  const handleLogoClick = () => {
    setActivePage('home');
  };

  const handleAdminLogout = () => {
    setAdminUnlocked(false);
    setAdminPinInput('');
    setEditingItem(null);
    setActivePage('home');
  };

  useEffect(() => {
    const hash = window.location.hash;
    const isRecoveryHash = Boolean(
      hash && (hash.includes('type=recovery') || hash.includes('access_token'))
    );

    if (isRecoveryHash) {
      window.history.replaceState(null, '', '/');
      Promise.resolve().then(() => {
        setActivePage('home');
        setAuthMode('login');
        setCurrentUser(null);
      });
    } else {
      supabase.auth.getSession().then(({ data: { session } }) => {
        setCurrentUser(session?.user ?? null);
        if (session?.user?.email) {
          setPreorderForm((prev) => ({ ...prev, email: session.user.email }));
        }
      });
    }

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY' || window.location.hash.includes('type=recovery')) {
        window.history.replaceState(null, '', '/');
        setCurrentUser(null);
        setActivePage('home');
        setAuthMode('login');
        return;
      }

      if (event === 'SIGNED_OUT') {
        setCurrentUser(null);
        return;
      }

      setAuthMode((currentMode) => {
        if (currentMode === 'update-password') {
          setCurrentUser(null);
          return currentMode;
        }
        setCurrentUser(session?.user ?? null);
        if (session?.user?.email) {
          setPreorderForm((prev) => ({ ...prev, email: session.user.email }));
        }
        return currentMode;
      });
    });

    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function initialLoad() {
      await refreshInventoryNow();
      await loadDssSettingsFromSupabase();
      if (!cancelled) setLoading(false);
    }

    initialLoad();

    const channel = supabase
      .channel('bytebuild-realtime-sync')
      .on('postgres_changes', { event: '*', schema: 'public', table: ACTIVE_TABLE }, () => {
        if (!cancelled) refreshInventoryNow();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: PREORDER_TABLE }, () => {
        if (!cancelled) refreshInventoryNow();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: REFERENCE_TABLE }, () => {
        if (!cancelled) refreshInventoryNow();
      })
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: DSS_SETTINGS_TABLE },
        (payload) => {
          if (!cancelled && payload?.new?.settings) {
            const nextRules = normalizeDssRules(payload.new.settings, DEFAULT_DSS_RULES);
            setDssRules(nextRules);
            localStorage.setItem('bytebuild_dss_rules', JSON.stringify(nextRules));
            setSettingsNotice('');
          }
        }
      )
      .subscribe((status) => {
        if (!cancelled) setRealtimeConnected(status === 'SUBSCRIBED');
      });

    return () => {
      cancelled = true;
      supabase.removeChannel(channel);
    };
  }, [refreshInventoryNow, loadDssSettingsFromSupabase]);

  useEffect(() => {
    let cancelled = false;

    async function syncUserRecords() {
      if (!currentUser) {
        if (!cancelled) {
          setSavedBuilds([]);
          setUserPreorders([]);
        }
        return;
      }

      try {
        const { data: builds, error: buildsErr } = await supabase
          .from('bytebuild_saved_builds')
          .select('*')
          .eq('user_id', currentUser.id)
          .order('created_at', { ascending: false });
        if (buildsErr) throw buildsErr;

        const { data: orders, error: ordersErr } = await supabase
          .from('bytebuild_preorder_requests')
          .select('*')
          .eq('user_id', currentUser.id)
          .order('created_at', { ascending: false });
        if (ordersErr) throw ordersErr;

        if (!cancelled) {
          if (builds) setSavedBuilds(builds);
          if (orders) setUserPreorders(orders);
        }
      } catch (err) {
        if (!cancelled) {
          showNotice('error', `Could not load account records: ${err.message}`, syncUserRecords);
        }
      }
    }

    syncUserRecords();
    return () => {
      cancelled = true;
    };
  }, [currentUser, showNotice]);

  useEffect(() => {
    if (activePage !== 'admin') return;
    let active = true;
    Promise.resolve().then(async () => {
      if (!active) return;
      await refreshAdminLogsNow();
    });
    return () => {
      active = false;
    };
  }, [activePage, refreshAdminLogsNow]);

  const handleAuthSubmit = async (e) => {
    e.preventDefault();
    setAuthLoading(true);
    setAuthError('');

    try {
      if (authMode === 'login') {
        const { data, error } = await supabase.auth.signInWithPassword({
          email: authEmail,
          password: authPassword,
        });
        if (error) throw error;
        if (data?.user) {
          setShowPassword(false);
          setCurrentUser(data.user);
          setActivePage('home');
        }
      } else {
        const { data, error } = await supabase.auth.signUp({
          email: authEmail,
          password: authPassword,
        });
        if (error) throw error;
        if (data?.user) {
          setShowPassword(false);
          setCurrentUser(data.user);
          setActivePage('home');
        }
      }
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setAuthLoading(false);
    }
  };

  const handlePasswordReset = async (e) => {
    e.preventDefault();
    setAuthLoading(true);
    setAuthError('');

    try {
      const { error } = await supabase.auth.resetPasswordForEmail(authEmail, {
        redirectTo: `${window.location.origin}/`,
      });
      if (error) throw error;
      setForgotEmailSent(true);
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setAuthLoading(false);
    }
  };

  const handleUpdatePassword = async (e) => {
    e.preventDefault();
    setAuthLoading(true);
    setAuthError('');

    try {
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) throw error;

      window.history.replaceState(null, '', '/');
      await supabase.auth.signOut();
      setCurrentUser(null);
      setAdminUnlocked(false);
      setNewPassword('');
      setAuthPassword('');
      setShowPassword(false);
      setAuthMode('login');
      setActivePage('home');
      showNotice('success', 'Password updated successfully! Please sign in with your new password.');
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setAuthLoading(false);
    }
  };

  const handleSignOut = async () => {
    await supabase.auth.signOut();
    setCurrentUser(null);
    setAdminUnlocked(false);
    setAdminPinInput('');
    setSavedBuilds([]);
    setUserPreorders([]);
    setAuthEmail('');
    setAuthPassword('');
    setNewPassword('');
    setShowPassword(false);
    setActivePage('home');
  };

  const handleAdminAddItem = async (e, targetType = 'catalog') => {
    e.preventDefault();
    setAdminSaving(true);

    const tableName =
      targetType === 'reference'
        ? REFERENCE_TABLE
        : adminTableSource === 'preorder'
        ? PREORDER_TABLE
        : ACTIVE_TABLE;

    const rawProductUrl = String(newItemForm.product_url || '').trim();
    const cleanedProductUrl = rawProductUrl ? sanitizeHttpsUrl(rawProductUrl) : null;
    if (rawProductUrl && !cleanedProductUrl) {
      setAdminSaving(false);
      showNotice('warning', 'Official Product URL must start with https:// (max 500 characters).');
      return;
    }

    try {
      const payload = {
        ...buildAdminInsertPayload(newItemForm, targetType, tableName),
        product_url: cleanedProductUrl,
      };
      const { error } = await supabase.from(tableName).insert([payload]);
      if (error) throw error;

      showNotice('success', `Added "${payload.name}" to ${tableName}.`);
      setNewItemForm({
        name: '',
        brand: '',
        category: newItemForm.category,
        price: '',
        stock_status: 'In Stock',
        socket: '',
        memory_type: '',
        form_factor: '',
        psu_tier: '',
        hardware_score: 78,
        specs: '',
        product_url: '',
      });
      await refreshInventoryNow();
    } catch (err) {
      showNotice('error', `Admin insert failed: ${err.message}`);
    } finally {
      setAdminSaving(false);
    }
  };

  const handleAdminSaveEdit = async (e) => {
    e.preventDefault();
    if (!editingItem) return;
    setAdminSaving(true);

    const tableName =
      editingItem._table ||
      (adminSection === 'reference'
        ? REFERENCE_TABLE
        : adminTableSource === 'preorder'
        ? PREORDER_TABLE
        : ACTIVE_TABLE);

    const rawProductUrl = String(editingItem.product_url || '').trim();
    const cleanedProductUrl = rawProductUrl ? sanitizeHttpsUrl(rawProductUrl) : null;
    if (rawProductUrl && !cleanedProductUrl) {
      setAdminSaving(false);
      showNotice('warning', 'Official Product URL must start with https:// (max 500 characters).');
      return;
    }

    try {
      const updates = {
        ...buildAdminUpdatePayload(editingItem, tableName === REFERENCE_TABLE),
        product_url: cleanedProductUrl,
      };
      const { error } = await supabase.from(tableName).update(updates).eq('id', editingItem.id);
      if (error) throw error;

      setEditingItem(null);
      showNotice('success', `Updated "${updates.name || editingItem.name}".`);
      await refreshInventoryNow();
    } catch (err) {
      showNotice('error', `Update failed: ${err.message}`);
    } finally {
      setAdminSaving(false);
    }
  };

  const handleAdminQuickStatusToggle = async (item, tableName, nextStatus) => {
    try {
      const { error } = await supabase.from(tableName).update({ stock_status: nextStatus }).eq('id', item.id);
      if (error) throw error;
      await refreshInventoryNow();
    } catch (err) {
      showNotice('error', `Status update failed: ${err.message}`);
    }
  };

  const handleAdminDeleteItem = async (item, tableName) => {
    if (!window.confirm(`Delete "${item.name}" from ${tableName}?`)) return;
    try {
      const { error } = await supabase.from(tableName).delete().eq('id', item.id);
      if (error) throw error;
      await refreshInventoryNow();
    } catch (err) {
      showNotice('error', `Delete failed: ${err.message}`);
    }
  };

  const handleAdminUpdatePreorderStatus = async (orderId, nextStatus) => {
    try {
      const { error } = await supabase
        .from('bytebuild_preorder_requests')
        .update({ status: nextStatus })
        .eq('id', orderId);
      if (error) throw error;
      await refreshAdminLogsNow();
    } catch (err) {
      showNotice('error', `Could not update pre-order: ${err.message}`);
    }
  };

  const handleSaveDssRules = async (e) => {
    e.preventDefault();
    const normalized = normalizeDssRules(dssRules, DEFAULT_DSS_RULES);
    setDssRules(normalized);
    localStorage.setItem('bytebuild_dss_rules', JSON.stringify(normalized));

    try {
      const { error } = await supabase.from(DSS_SETTINGS_TABLE).upsert(
        {
          id: 1,
          settings: normalized,
          updated_at: new Date().toISOString(),
          updated_by: currentUser?.email || 'admin',
        },
        { onConflict: 'id' }
      );
      if (error) throw error;
      setSettingsNotice('');
      showNotice('success', 'Saved DSS rules to Supabase shared settings and local storage.');
    } catch (err) {
      setSettingsNotice('Using local settings (shared settings unavailable)');
      showNotice(
        'warning',
        `Saved locally, but shared Supabase settings could not be updated (${err.message}).`,
        () => handleSaveDssRules(e)
      );
    }
  };

  const handleAddCustomPart = (e) => {
    e.preventDefault();
    const customItem = createCustomOwnedPart(customPartForm);
    if (!customItem) return;

    const matchedCategory =
      CATEGORIES.find((cat) => normalizeText(cat) === normalizeText(customItem.category)) ||
      customItem.category;

    setExistingPc((prev) => {
      const next = {
        ...prev,
        [matchedCategory]: {
          ...customItem,
          category: matchedCategory,
          isCustom: true,
          unverified: true,
        },
      };
      const combinedCount = CATEGORIES.filter(
        (cat) => Boolean(selectedBuild[cat] || next[cat])
      ).length;
      if (combinedCount === CATEGORIES.length) {
        setUpgradeFocused(true);
      }
      return next;
    });
    setCustomModalOpen(false);
    setCustomPartForm({
      category: matchedCategory,
      name: '',
      brand: 'Custom',
      price: '',
      socket: '',
      memory_type: '',
      form_factor: '',
      wattage: '',
      specs: '',
      specs_url: '',
    });
  };

  const allCatalogPool = useMemo(
    () => [...activeProducts, ...preorderProducts, ...referenceParts],
    [activeProducts, preorderProducts, referenceParts]
  );

  const runMultiPassRecognition = useCallback(
    async (file, onProgress) => {
      const worker = await getOrCreateOcrWorker(onProgress);
      const passes = await prepareOcrImagePasses(file, 2000);

      await worker.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
      const resPass1 = await worker.recognize(passes.enhancedUrl);

      await worker.setParameters({ tessedit_pageseg_mode: '11', tessedit_char_whitelist: '' });
      const resPass2 = await worker.recognize(passes.thresholdUrl);

      const conf1 = Number(resPass1?.data?.confidence || 0);
      const conf2 = Number(resPass2?.data?.confidence || 0);
      const text1 = String(resPass1?.data?.text || '').trim();
      const text2 = String(resPass2?.data?.text || '').trim();

      const matches1 = matchOcrTextToCatalog(text1, activeProducts, preorderProducts).filter(
        (m) => m.status === 'Matched'
      ).length;
      const matches2 = matchOcrTextToCatalog(text2, activeProducts, preorderProducts).filter(
        (m) => m.status === 'Matched'
      ).length;

      if (matches2 > matches1 || (matches2 === matches1 && conf2 > conf1)) {
        return { rawText: text2, confidence: conf2 };
      }
      return { rawText: text1, confidence: conf1 };
    },
    [getOrCreateOcrWorker, activeProducts, preorderProducts]
  );

  const handleOcrScanImage = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setOcrLoading(true);
    setOcrError('');
    setOcrProgress('Preparing image...');
    setOcrScanResults([]);

    try {
      const { rawText, confidence } = await runMultiPassRecognition(file, (m) => {
        if (m?.status) {
          const pct = typeof m.progress === 'number' ? ` (${Math.round(m.progress * 100)}%)` : '';
          setOcrProgress(`${m.status}${pct}`);
        }
      });

      setOcrText(rawText);
      if (confidence < 55) {
        setShowRawOcrText(true);
      }
      const results = matchOcrTextToCatalog(rawText, activeProducts, preorderProducts).map(
        (entry) => ({
          ...entry,
          confirmed: entry.status === 'Matched',
        })
      );
      setOcrScanResults(results);
    } catch (err) {
      setOcrError(err?.message || 'Failed to read spec sheet image via OCR.');
    } finally {
      setOcrLoading(false);
      setOcrProgress('');
    }
  };

  const handleRematchEditedOcrText = () => {
    const results = matchOcrTextToCatalog(ocrText, activeProducts, preorderProducts).map(
      (entry) => ({
        ...entry,
        confirmed: entry.status === 'Matched',
      })
    );
    setOcrScanResults(results);
  };

  const handleToggleConfirmOcrLine = (idx, nextConfirmed) => {
    setOcrScanResults((prev) =>
      prev.map((row, i) => (i === idx ? { ...row, confirmed: nextConfirmed } : row))
    );
  };

  const handleChangeOcrLinePart = (idx, partId) => {
    const found = allCatalogPool.find((p) => String(p.id) === String(partId)) || null;
    setOcrScanResults((prev) =>
      prev.map((row, i) =>
        i === idx
          ? {
              ...row,
              matchedPart: found,
              status: found ? 'Matched' : 'Unavailable',
              confidence: found ? Math.max(Number(row.confidence || 0), 0.8) : 0,
              reason: found ? 'Manually selected by user' : 'Skipped / cleared',
              confirmed: Boolean(found),
            }
          : row
      )
    );
  };

  const handleLoadConfirmedOcrParts = () => {
    setSelectedBuild((prev) => applyInStockOcrMatches(prev, ocrScanResults).build);
  };

  const handleRunOcrLabImage = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setOcrLabRunning(true);
    try {
      const { rawText } = await runMultiPassRecognition(file);
      const cleaned = cleanOcrText(rawText);
      setOcrLabOutput(cleaned);

      const truthLines = String(ocrLabTruth || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const outLines = cleaned
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      const truthFlat = truthLines.join(' ');
      const outFlat = outLines.join(' ');
      const maxLen = Math.max(truthFlat.length, outFlat.length, 1);
      const dist = levenshteinDistance(truthFlat, outFlat);
      const charAccuracy = Number(Math.max(0, (1 - dist / maxLen) * 100).toFixed(2));

      let matchedLineCount = 0;
      for (const tLine of truthLines) {
        const hit = outLines.some(
          (oLine) =>
            oLine.toLowerCase().includes(tLine.toLowerCase()) ||
            tLine.toLowerCase().includes(oLine.toLowerCase())
        );
        if (hit) matchedLineCount += 1;
      }
      const lineMatchRate =
        truthLines.length > 0
          ? Number(((matchedLineCount / truthLines.length) * 100).toFixed(2))
          : 0;

      setOcrLabMetrics({
        charAccuracy,
        lineMatchRate,
        truthLinesCount: truthLines.length,
        matchedLineCount,
      });
    } catch (err) {
      showNotice('error', `OCR Lab error: ${err.message}`);
    } finally {
      setOcrLabRunning(false);
    }
  };

  const handleExportOcrLabCsv = () => {
    if (!ocrLabMetrics) return;
    const rows = [
      ['metric', 'value'],
      ['character_accuracy_pct', ocrLabMetrics.charAccuracy],
      ['line_match_rate_pct', ocrLabMetrics.lineMatchRate],
      ['truth_lines', ocrLabMetrics.truthLinesCount],
      ['matched_lines', ocrLabMetrics.matchedLineCount],
    ];
    const csv = rows.map((r) => r.join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'bytebuild-ocr-lab.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const products = inventoryMode === 'active' ? activeProducts : preorderProducts;

  const upgradeCatalogProducts = useMemo(() => {
    if (upgradeMode === 'reference') return referenceParts;
    return activeProducts;
  }, [upgradeMode, referenceParts, activeProducts]);

  const catalogProducts = useMemo(() => {
    if (activePage === 'upgrade') return upgradeCatalogProducts;
    return products;
  }, [activePage, upgradeCatalogProducts, products]);

  const selectedItems = useMemo(() => Object.values(selectedBuild).filter(Boolean), [selectedBuild]);
  const existingItems = useMemo(() => Object.values(existingPc).filter(Boolean), [existingPc]);

  const effectiveParts = useMemo(
    () =>
      CATEGORIES.reduce((acc, cat) => {
        acc[cat] = selectedBuild[cat] || existingPc[cat] || null;
        return acc;
      }, {}),
    [selectedBuild, existingPc]
  );

  const effectiveItems = useMemo(
    () => Object.values(effectiveParts).filter(Boolean),
    [effectiveParts]
  );

  const missingCoreLabels = useMemo(() => {
    if (activePage === 'upgrade') {
      return getUpgradeMissingCoreLabels({ existingPc, selectedBuild });
    }
    const missing = [];
    if (!selectedBuild.Processors) missing.push('CPU');
    if (!selectedBuild.Motherboards) missing.push('Motherboard');
    if (!selectedBuild.Memory) missing.push('RAM');
    if (!selectedBuild.Storage) missing.push('Boot Drive');
    if (!selectedBuild['Power Supplies']) missing.push('PSU');
    if (!selectedBuild.Cases) missing.push('Case');
    return missing;
  }, [activePage, existingPc, selectedBuild]);

  const isBuildIncomplete =
    activePage === 'upgrade'
      ? (selectedItems.length > 0 || existingItems.length > 0) && missingCoreLabels.length > 0
      : selectedItems.length > 0 && missingCoreLabels.length > 0;

  const incompleteBadgeText =
    missingCoreLabels.length === 1 && missingCoreLabels[0] === 'PSU'
      ? 'Incomplete rig — missing: PSU'
      : `Incomplete rig — missing: ${missingCoreLabels.join(', ')}`;

  const customPartFlags = useMemo(
    () => getCustomBuildSummary(activePage === 'upgrade' ? effectiveParts : selectedBuild),
    [activePage, effectiveParts, selectedBuild]
  );
  const hasAnyUnverifiedPart = customPartFlags.hasCustomPart;

  const totalPrice = useMemo(() => {
    if (activePage === 'upgrade') {
      return CATEGORIES.reduce((sum, cat) => {
        const upg = selectedBuild[cat];
        if (!upg) return sum;
        return sum + getEffectiveItemPrice(cat, upg, selectedRamCount);
      }, 0);
    }
    return calculateBuildTotal(selectedBuild, CATEGORIES, selectedRamCount);
  }, [activePage, selectedBuild, selectedRamCount]);

  const unifiedUpgradeRows = useMemo(
    () =>
      buildUnifiedUpgradeRows({
        existingPc,
        selectedBuild,
        existingRamCount,
        selectedRamCount,
      }),
    [existingPc, selectedBuild, existingRamCount, selectedRamCount]
  );

  const activeRamCount = selectedBuild.Memory ? selectedRamCount : existingRamCount;
  const currentPsu = effectiveParts['Power Supplies'];
  const currentCpu = effectiveParts.Processors;
  const currentGpu = effectiveParts['Video Cards'];

  const psuInfo = useMemo(() => getPsuProfile(currentPsu), [currentPsu]);

  const powerMetrics = useMemo(() => {
    const bufferWatts = Number(dssRules.psuBufferWatts || 120);
    return calculateRigWattage(effectiveParts, activeRamCount || 2, {
      overclocked: overclockEnabled,
      bufferWatts,
    });
  }, [effectiveParts, activeRamCount, overclockEnabled, dssRules.psuBufferWatts]);

  const ruleResults = useMemo(
    () =>
      evaluateBuildRules(effectiveParts, {
        ramStickCount: activeRamCount || 2,
        peakWatts: powerMetrics.activePeakWatts,
        recommendedPsuWatts: powerMetrics.recommendedPsuWatts,
        minRamGb: Number(dssRules.minRecommendedRamGB || 16),
        minStorageGb: Number(dssRules.minStorageCapacityGB || 500),
        hasEstimatedPower: Boolean(
          powerMetrics.hasMissingSpecs || powerMetrics.hasEstimatedCpuPeak
        ),
      }),
    [effectiveParts, activeRamCount, powerMetrics, dssRules]
  );

  const nextUpgradeNotes = useMemo(
    () =>
      buildNextUpgradeNotes({
        existingPc,
        selectedBuild,
        effectiveParts,
        ramStickCount: activeRamCount || 2,
        powerMetrics,
        ruleResults,
      }),
    [existingPc, selectedBuild, effectiveParts, activeRamCount, powerMetrics, ruleResults]
  );

  const verificationCoverage = useMemo(
    () => getVerificationCoverage(ruleResults),
    [ruleResults]
  );

  const compatibilityScore = useMemo(
    () => calculateCompatibilityScore(ruleResults),
    [ruleResults]
  );

  const bottleneckBalance = useMemo(
    () => evaluateBottleneckBalance(currentCpu, currentGpu),
    [currentCpu, currentGpu]
  );

  const { actionableIssues, unknownCatalogIssues } = useMemo(
    () => buildDiagnosticIssues(ruleResults),
    [ruleResults]
  );

  const recommendation = useMemo(
    () =>
      buildSystemRecommendation({
        actionableIssues,
        selectedItems: activePage === 'upgrade' ? effectiveItems : selectedItems,
        existingPc,
        currentCpu,
        currentPsu,
        psuTier: psuInfo.tier,
        activePeakWatts: powerMetrics.activePeakWatts,
        recommendedPsuWatts: powerMetrics.recommendedPsuWatts,
      }),
    [
      actionableIssues,
      activePage,
      effectiveItems,
      selectedItems,
      existingPc,
      currentCpu,
      currentPsu,
      psuInfo.tier,
      powerMetrics.activePeakWatts,
      powerMetrics.recommendedPsuWatts,
    ]
  );

  const performanceTier = useMemo(
    () =>
      evaluatePerformanceTier({
        currentCpu,
        currentGpu,
        actionableIssues,
        workloadProfile: assistantProfile,
      }),
    [currentCpu, currentGpu, actionableIssues, assistantProfile]
  );

  const activeRule = useMemo(
    () => ruleResults.find((r) => r.ruleId === selectedRuleId) || ruleResults[0] || null,
    [ruleResults, selectedRuleId]
  );

  const comparisonItems = useMemo(
    () =>
      allCatalogPool
        .filter((item) => normalizeText(item.category) === normalizeText(compareCategory))
        .slice(0, 4),
    [allCatalogPool, compareCategory]
  );

  const catalogFilterOpts = useMemo(
    () => ({
      isReferenceView: activePage === 'upgrade' && upgradeMode === 'reference',
      inventoryMode,
      showSoldOut,
    }),
    [activePage, upgradeMode, inventoryMode, showSoldOut]
  );

  const brandsForActiveCategory = useMemo(
    () => getBrandsForCategory(catalogProducts, activeTab, catalogFilterOpts),
    [catalogProducts, activeTab, catalogFilterOpts]
  );

  const formFactorsForActiveCategory = useMemo(
    () => getFormFactorsForCategory(catalogProducts, activeTab, catalogFilterOpts),
    [catalogProducts, activeTab, catalogFilterOpts]
  );

  const filteredProducts = useMemo(() => {
    const base = filterAndSortCatalogProducts(catalogProducts, {
      category: activeTab,
      searchQuery,
      brand: selectedBrand,
      formFactor: selectedFormFactor,
      minPrice,
      maxPrice,
      sortBy,
      ...catalogFilterOpts,
    });
    if (base.length === 0 && normalizeText(activeTab) === 'hard drives') {
      const q = normalizeText(searchQuery);
      return catalogProducts.filter((item) => {
        if (normalizeText(item?.category) !== 'hard drives') return false;
        if (selectedBrand !== 'All' && item?.brand !== selectedBrand) return false;
        if (q && !normalizeText(`${item?.name} ${item?.brand} ${item?.specs}`).includes(q)) {
          return false;
        }
        return true;
      });
    }
    return base;
  }, [
    catalogProducts,
    activeTab,
    searchQuery,
    selectedBrand,
    selectedFormFactor,
    minPrice,
    maxPrice,
    sortBy,
    catalogFilterOpts,
  ]);

  const categoryCounts = useMemo(() => {
    const counts = { ...getCategoryCounts(catalogProducts, catalogFilterOpts) };
    if (counts['Hard Drives'] === undefined) {
      counts['Hard Drives'] = catalogProducts.filter(
        (item) => normalizeText(item?.category) === 'hard drives'
      ).length;
    }
    return counts;
  }, [catalogProducts, catalogFilterOpts]);

  const slotManifestRows = useMemo(
    () => buildSlotManifestRows(selectedBuild, selectedRamCount),
    [selectedBuild, selectedRamCount]
  );

  const powerDisplaySummary = useMemo(
    () =>
      computePowerDisplayMetrics({
        powerMetrics,
        psuInfo,
        powerDisplayView,
        overclockEnabled,
      }),
    [powerMetrics, psuInfo, powerDisplayView, overclockEnabled]
  );

  const handleRunSmartBuildAssistant = () => {
    const profileKey = assistantProfile === 'Mixed/Balanced' ? 'Balanced' : assistantProfile;

    const result = runSmartBuildAssistant({
      products: activeProducts,
      budgetInput: assistantBudget,
      profile: profileKey,
      platformPreference,
      variationIndex: buildVariationCount,
      overclockEnabled,
    });

    if (!result.ok) {
      setAssistantStatus(result.reason || 'Unable to generate build.');
      return;
    }

    setSelectedBuild(result.build);
    setSelectedRamCount(result.ramStickCount || 2);

    const notes = Array.isArray(result.notes) ? result.notes : [];
    const highlights = [];

    if (notes.some((n) => /paired .* for 500gb\+ storage/i.test(String(n)))) {
      highlights.push('Included extra storage so you have at least 500GB total.');
    }
    if (notes.some((n) => /skipped budget\/unrated psu|adjusted psu/i.test(String(n)))) {
      highlights.push('Equipped with a reliable power supply for safe headroom.');
    }
    if (notes.some((n) => /swapped gpu|adjusted cpu/i.test(String(n)))) {
      highlights.push('Parts were balanced to stay within your budget.');
    }

    const totalFormatted = Number(result.totalPrice || 0).toLocaleString();
    const budgetFormatted = Number(assistantBudget || 0).toLocaleString();
    const platformText = result.platform ? ` (${result.platform})` : '';
    const baseLine = result.withinBudget
      ? `Built a ${assistantProfile} PC for ₱${totalFormatted} within your ₱${budgetFormatted} budget${platformText}.`
      : result.statusMessage;

    setAssistantStatus(
      highlights.length > 0 ? `${baseLine} ${highlights.join(' ')}` : baseLine
    );
    setBuildVariationCount((prev) => prev + 1);
    setBuildFocused(true);
  };

  const handleExportQuotation = async () => {
    const exportBuild = activePage === 'upgrade' ? effectiveParts : selectedBuild;
    const exportItems = Object.values(exportBuild).filter(Boolean);
    if (exportItems.length === 0) return;

    if (!quoteConsentChecked) {
      showNotice('warning', 'Please check the Data Privacy notice before exporting a quotation.');
      return;
    }

    setExportingQuote(true);
    const refCode = `BB-${printReferenceId}`;
    const fileName = `ByteBuild-Quotation-${refCode}.html`;

    try {
      const payload = buildQuotationPayload({
        refCode,
        currentUser,
        selectedBuild: exportBuild,
        selectedRamCount: activeRamCount || 2,
        totalPrice,
        compatibilityScore,
      });
      const { error } = await supabase.from('bytebuild_quotations').insert([payload]);
      if (error) {
        showNotice(
          'warning',
          `Quotation export ready, but database log failed (${error.message}).`,
          handleExportQuotation
        );
      }
    } catch (err) {
      showNotice(
        'warning',
        `Quotation export ready, but database log failed (${err.message}).`,
        handleExportQuotation
      );
    }

    try {
      const invoiceHtml = buildQuotationHtmlDocument({
        refCode,
        printDateString,
        selectedBuild: exportBuild,
        selectedRamCount: activeRamCount || 2,
        totalPrice,
        compatibilityScore,
        verificationCoverage,
        activePeakWatts: powerMetrics.activePeakWatts,
        recommendedPsuWatts: powerMetrics.recommendedPsuWatts,
      });

      const blob = new Blob([invoiceHtml], { type: 'text/html;charset=utf-8' });
      const fileObj =
        typeof File !== 'undefined' ? new File([blob], fileName, { type: 'text/html' }) : null;

      if (
        fileObj &&
        typeof navigator !== 'undefined' &&
        typeof navigator.share === 'function' &&
        (!navigator.canShare || navigator.canShare({ files: [fileObj] }))
      ) {
        try {
          await navigator.share({
            title: `ByteBuild Quotation ${refCode}`,
            text: `ByteBuild Quotation (${refCode})`,
            files: [fileObj],
          });
          return;
        } catch (shareErr) {
          if (shareErr?.name === 'AbortError') return;
        }
      }

      const url = URL.createObjectURL(blob);
      const isAndroid =
        typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent || '');

      if (isAndroid) {
        const opened = window.open(url, '_blank', 'noopener,noreferrer');
        if (!opened) {
          const a = document.createElement('a');
          a.href = url;
          a.download = fileName;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        }
        setTimeout(() => URL.revokeObjectURL(url), 15000);
      } else {
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      }
    } finally {
      setExportingQuote(false);
    }
  };

  const handleSelectProduct = (product) => {
    const matchedCategory = CATEGORIES.find(
      (category) => normalizeText(category) === normalizeText(product?.category)
    );
    if (!matchedCategory) return;

    const updatedItem = {
      ...product,
      stock_status:
        inventoryMode === 'preorder'
          ? 'Pre-Order'
          : product.stock_status || 'In Stock',
    };

    setSelectedBuild((prev) => {
      const next = {
        ...prev,
        [matchedCategory]: updatedItem,
      };
      if (
        activePage === 'builder' &&
        Object.values(next).filter(Boolean).length === CATEGORIES.length
      ) {
        setBuildFocused(true);
      }
      if (activePage === 'upgrade') {
        const combinedCount = CATEGORIES.filter(
          (cat) => Boolean(next[cat] || existingPc[cat])
        ).length;
        if (combinedCount === CATEGORIES.length) {
          setUpgradeFocused(true);
        }
      }
      return next;
    });

    if (matchedCategory === 'Memory' && isPrebundledKit(product)) {
      setSelectedRamCount((prev) => Math.max(Number(prev) || 2, 2));
    }
  };

  const handleSetExistingPart = (category, product) => {
    const rawCat = normalizeText(category || product?.category);
    const matchedCategory =
      CATEGORIES.find((cat) => normalizeText(cat) === rawCat) ||
      (rawCat === 'hard drives' ? CATEGORIES.find((cat) => normalizeText(cat) === 'storage') : null);
    if (!matchedCategory) return;

    setExistingPc((prev) => {
      const next = { ...prev, [matchedCategory]: product };
      const combinedCount = CATEGORIES.filter(
        (cat) => Boolean(selectedBuild[cat] || next[cat])
      ).length;
      if (combinedCount === CATEGORIES.length) {
        setUpgradeFocused(true);
      }
      return next;
    });
  };

  const handleUpgradeAction = (category, product) => {
    if (activePage === 'upgrade' && upgradeMode === 'reference') {
      handleSetExistingPart(category, product);
      return;
    }
    if (inventoryMode === 'preorder' || product.stock_status === 'Pre-Order') {
      setPreorderModalItem(product);
      return;
    }
    handleSelectProduct(product);
  };

  const handleClearBuild = () => {
    setSelectedBuild(INITIAL_BUILD);
    setSelectedRamCount(2);
    setBuildVariationCount(0);
    setAssistantStatus('');
    setBuildFocused(false);
  };

  const handleClearExistingPc = () => {
    setExistingPc(INITIAL_EXISTING_PC);
    setExistingRamCount(2);
    setUpgradeFocused(false);
  };

  const handleSaveCurrentBuild = async () => {
    if (!currentUser) {
      alert('Please sign in or create an account to save your PC build.');
      setActivePage('login');
      return;
    }
    const buildToSave = activePage === 'upgrade' ? effectiveParts : selectedBuild;
    const countToSave = Object.values(buildToSave).filter(Boolean).length;
    if (countToSave === 0) {
      alert('Your build is empty. Select components first.');
      return;
    }
    if (!saveConsentChecked) {
      showNotice('warning', 'Please confirm the Data Privacy notice before saving your build.');
      return;
    }
    setSavingBuild(true);
    try {
      const buildName = prompt('Enter a name for this build:', `Rig - ${printDateString}`);
      if (!buildName) {
        setSavingBuild(false);
        return;
      }
      const { error } = await supabase.from('bytebuild_saved_builds').insert([
        {
          user_id: currentUser.id,
          build_name: buildName,
          build_data: { ...buildToSave, __ramStickCount: activeRamCount || 2 },
          total_price: totalPrice,
          compatibility_score: compatibilityScore,
        },
      ]);
      if (error) throw error;
      showNotice('success', 'Build saved successfully! View it under your Account tab.');
      const { data: builds } = await supabase
        .from('bytebuild_saved_builds')
        .select('*')
        .eq('user_id', currentUser.id)
        .order('created_at', { ascending: false });
      if (builds) setSavedBuilds(builds);
    } catch (err) {
      showNotice('error', `Could not save build: ${err.message}`, handleSaveCurrentBuild);
    } finally {
      setSavingBuild(false);
    }
  };

  const handleLoadSavedBuild = (buildRecord) => {
    const { buildData, ramStickCount } = normalizeSavedBuildRecord(buildRecord);
    setSelectedBuild({ ...INITIAL_BUILD, ...buildData });
    setSelectedRamCount(ramStickCount);
    setActivePage('builder');
    setBuildFocused(true);
  };

  const handleDeleteSavedBuild = async (buildId) => {
    if (!window.confirm('Delete this saved build?')) return;
    try {
      const { error } = await supabase.from('bytebuild_saved_builds').delete().eq('id', buildId);
      if (error) throw error;
      setSavedBuilds((prev) => prev.filter((b) => b.id !== buildId));
    } catch (err) {
      showNotice('error', `Delete failed: ${err.message}`);
    }
  };

  const handlePreorderSubmit = async (e) => {
    e.preventDefault();
    if (!preorderModalItem) return;
    if (!preorderForm.consent) {
      showNotice('warning', 'Please accept the Data Privacy notice before submitting a pre-order.');
      return;
    }

    const validation = validatePreorderInput({
      customerName: preorderForm.customer_name,
      contactNumber: preorderForm.contact_number,
    });
    if (!validation.valid) {
      showNotice('warning', validation.error);
      return;
    }

    setPreorderSubmitting(true);
    try {
      const payload = buildPreorderRequestPayload({
        currentUser,
        customerName: validation.customerName,
        contactNumber: validation.contactNumber,
        email: preorderForm.email,
        product: preorderModalItem,
      });

      const { error } = await supabase.from('bytebuild_preorder_requests').insert([payload]);
      if (error) throw error;
      showNotice('success', `Pre-order submitted for ${preorderModalItem.name}.`);
      setPreorderModalItem(null);
      setPreorderForm({
        customer_name: '',
        contact_number: '',
        email: currentUser?.email || '',
        consent: false,
      });
    } catch (err) {
      showNotice('error', `Pre-order failed: ${err.message}`, () => handlePreorderSubmit(e));
    } finally {
      setPreorderSubmitting(false);
    }
  };

  const getStatusBadgeStyle = (status) => {
    if (status === 'pass') {
      return {
        borderColor: 'var(--ok)',
        color: 'var(--ok)',
        backgroundColor: 'var(--ok-bg)',
      };
    }
    if (status === 'warn') {
      return {
        borderColor: 'var(--warm)',
        color: 'var(--warm)',
        backgroundColor: 'var(--warm-bg)',
      };
    }
    if (status === 'fail') {
      return {
        borderColor: 'var(--fail)',
        color: 'var(--fail)',
        backgroundColor: 'var(--fail-bg)',
      };
    }
    return {
      borderColor: 'var(--line)',
      color: 'var(--mute)',
      backgroundColor: 'transparent',
    };
  };

  const renderProductRow = (product, allowAdd = true, existingCategory = null) => {
    const isReferenceView = activePage === 'upgrade' && upgradeMode === 'reference';
    const status = getItemDisplayStatus(product, { inventoryMode, isReferenceView });
    const isSoldOut = status === 'Sold Out';
    const isInStock = status === 'In Stock';
    const formFactorTag = detectPartFormFactor(product);
    const isPsu = normalizeText(product?.category) === 'power supplies';
    const psu = isPsu ? getPsuProfile(product) : null;
    const learnUrl = getPartLearnMoreHref(product);
    const imagesUrl = getPartImagesHref(product);

    let buttonLabel = '+ Add';
    if (isSoldOut) buttonLabel = 'Sold Out';
    else if (activePage === 'upgrade' && upgradeMode === 'reference') buttonLabel = 'Select Owned';
    else if (activePage === 'upgrade' && upgradeMode === 'shop') buttonLabel = 'Choose Upgrade';
    else if (inventoryMode === 'preorder' || product.stock_status === 'Pre-Order') buttonLabel = 'Pre-Order';

    return (
      <div
        key={`row-${product.id}`}
        style={{
          backgroundColor: 'var(--panel)',
          borderColor: 'var(--line)',
        }}
        onMouseEnter={(e) => {
          if (!isSoldOut) e.currentTarget.style.borderColor = 'var(--card-hover)';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.borderColor = 'var(--line)';
        }}
        className={`border rounded-[12px] px-4 py-4 sm:px-5 sm:py-4 grid grid-cols-1 sm:grid-cols-[92px_minmax(0,1fr)_auto] items-start sm:items-center gap-4 text-left ${
          isSoldOut ? 'opacity-65' : ''
        }`}
      >
        <div className="flex items-start gap-3.5 sm:contents">
          <div
            style={{
              backgroundColor: 'var(--icon-bg)',
              borderColor: 'var(--icon-dash)',
            }}
            className="w-16 h-16 sm:w-[92px] sm:h-[76px] shrink-0 rounded-[8px] border border-dashed flex items-center justify-center"
          >
            <CategoryLineIcon category={product.category} className="w-7 h-7 sm:w-8 sm:h-8" />
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono-tabular">
              <span style={{ color: 'var(--ink)' }} className="font-semibold uppercase">
                {product.brand || 'OEM'}
              </span>
              <span style={{ color: 'var(--mute)' }}>·</span>
              <span style={{ color: 'var(--mute)' }}>{product.sku_code || product.id}</span>
              <span style={{ color: 'var(--mute)' }}>·</span>
              <span className="inline-flex items-center gap-1.5" style={{ color: isInStock ? 'var(--ok)' : 'var(--mute)' }}>
                <span
                  className="w-1.5 h-1.5 rounded-full inline-block"
                  style={{ backgroundColor: isInStock ? 'var(--ok)' : 'var(--mute)' }}
                />
                {status}
              </span>
              {formFactorTag !== 'Standard' && (
                <span
                  style={{ borderColor: 'var(--line)', color: 'var(--mute)' }}
                  className="border px-1.5 py-0.2 rounded text-[10px]"
                >
                  {formFactorTag}
                </span>
              )}
              {isPsu && psu && (
                <span
                  style={{ borderColor: 'var(--line)', color: 'var(--mute)' }}
                  className="border px-1.5 py-0.2 rounded text-[10px]"
                >
                  SPL Tier {psu.tier}
                </span>
              )}
            </div>

            <h4
              onClick={() => setSelectedProduct(product)}
              style={{ color: 'var(--ink)' }}
              className="text-[17px] font-medium leading-snug mt-1 cursor-pointer truncate hover:opacity-80"
            >
              {product.name}
            </h4>

            <p style={{ color: 'var(--mute)' }} className="text-[13.5px] mt-0.5 line-clamp-1">
              {product.specs || 'Standard specification'}
            </p>
          </div>
        </div>

        <div
          style={{ borderColor: 'var(--line)' }}
          className="flex flex-wrap sm:flex-col items-center sm:items-end justify-between gap-2.5 pt-3 sm:pt-0 border-t sm:border-t-0"
        >
          <div className="text-left sm:text-right">
            <span style={{ color: 'var(--mute)' }} className="text-[11px] uppercase tracking-wider block">
              Retail
            </span>
            <span style={{ color: 'var(--ink)' }} className="text-[20px] font-medium font-mono-tabular leading-tight">
              {status === 'reference' || !product.price ? 'Owned' : peso(product.price)}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <a
              href={learnUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ borderColor: 'var(--line)', color: 'var(--link)', backgroundColor: 'var(--panel)' }}
              className="min-h-[44px] sm:min-h-0 px-3 py-1.5 rounded-[8px] border text-xs font-medium inline-flex items-center hover:opacity-85"
            >
              Learn more
            </a>
            <a
              href={imagesUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ borderColor: 'var(--line)', color: 'var(--mute)', backgroundColor: 'var(--panel)' }}
              className="min-h-[44px] sm:min-h-0 px-2.5 py-1.5 rounded-[8px] border text-xs font-medium inline-flex items-center hover:opacity-85"
            >
              Images
            </a>
            <button
              type="button"
              onClick={() => setSelectedProduct(product)}
              style={{ borderColor: 'var(--line)', color: 'var(--ink)', backgroundColor: 'var(--panel)' }}
              className="min-h-[44px] sm:min-h-0 px-3 py-1.5 rounded-[8px] border text-xs font-medium hover:opacity-85"
            >
              Specs
            </button>
            {allowAdd && (
              <button
                type="button"
                disabled={isSoldOut}
                onClick={() =>
                  !isSoldOut && handleUpgradeAction(existingCategory || product.category, product)
                }
                style={{
                  backgroundColor: isSoldOut ? 'var(--line)' : 'var(--accent)',
                  color: isSoldOut ? 'var(--mute)' : '#ffffff',
                }}
                className={`min-h-[44px] sm:min-h-0 px-3.5 py-1.5 rounded-[8px] text-xs font-medium ${
                  isSoldOut ? 'cursor-not-allowed' : 'hover:opacity-90'
                }`}
              >
                {buttonLabel}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  const displayCategories = useMemo(() => {
    const hasHardDrives =
      CATEGORIES.some((c) => normalizeText(c) === 'hard drives') ||
      referenceParts.some((p) => normalizeText(p?.category) === 'hard drives');
    if (hasHardDrives && !CATEGORIES.some((c) => normalizeText(c) === 'hard drives')) {
      const storageIdx = CATEGORIES.findIndex((c) => normalizeText(c) === 'storage');
      const next = [...CATEGORIES];
      if (storageIdx >= 0) next.splice(storageIdx + 1, 0, 'Hard Drives');
      else next.push('Hard Drives');
      return next;
    }
    return CATEGORIES;
  }, [referenceParts]);

  const renderCategoryNavStrip = () => (
    <div
      style={{ borderColor: 'var(--line)' }}
      className="flex gap-5 overflow-x-auto border-b scroll-smooth pb-1"
    >
      {displayCategories.map((category) => {
        const isActive = activeTab === category && activePage !== 'home';
        const hasSelection =
          activePage === 'upgrade'
            ? Boolean(selectedBuild[category] || existingPc[category])
            : Boolean(selectedBuild[category]);
        return (
          <button
            key={category}
            onClick={() => {
              setActiveTab(category);
              setSelectedBrand('All');
              setSelectedFormFactor('All');
              setSearchQuery('');
              if (activePage === 'home') setActivePage('products');
            }}
            style={{
              color: isActive ? 'var(--ink)' : 'var(--mute)',
              borderBottomColor: isActive ? 'var(--link)' : 'transparent',
            }}
            className="shrink-0 min-h-[44px] pb-2.5 pt-1 border-b text-[14px] font-medium flex items-center gap-2 hover:opacity-90"
          >
            <span>{getCategoryLabel(category)}</span>
            {hasSelection && (
              <span
                className="w-1.5 h-1.5 rounded-full"
                style={{ backgroundColor: 'var(--ok)' }}
              />
            )}
            <span className="text-[11px] font-mono-tabular opacity-70">
              {categoryCounts[category] || 0}
            </span>
          </button>
        );
      })}
    </div>
  );

  const renderSmartBuildAssistantBar = () => (
    <div
      style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
      className="border rounded-[12px] p-5 text-left space-y-4"
    >
      <div
        style={{ borderColor: 'var(--line)' }}
        className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 border-b pb-3"
      >
        <div>
          <span
            style={{ color: 'var(--link)' }}
            className="text-[12px] font-mono-tabular uppercase tracking-[0.18em] block"
          >
            SMART BUILD · RULE-BASED DSS
          </span>
          <h3 style={{ color: 'var(--ink)' }} className="text-[17px] font-medium mt-0.5">
            Auto-Generate Recommended System Build
          </h3>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {[10000, 25000, 40000, 65000, 95000].map((preset) => {
            const activePreset = Number(assistantBudget) === preset;
            return (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  setAssistantBudget(preset);
                  setBuildVariationCount(0);
                }}
                style={{
                  backgroundColor: activePreset ? 'var(--accent)' : 'var(--bg)',
                  borderColor: activePreset ? 'var(--accent)' : 'var(--line)',
                  color: activePreset ? '#ffffff' : 'var(--mute)',
                }}
                className="min-h-[36px] px-2.5 py-1 rounded-[8px] text-[11px] font-mono-tabular border"
              >
                {peso(preset)}
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
        <div className="sm:col-span-3">
          <label style={{ color: 'var(--mute)' }} className="text-xs block mb-1">
            Target Budget (PHP)
          </label>
          <input
            type="number"
            min="1"
            step="500"
            value={assistantBudget}
            onChange={(e) => {
              setAssistantBudget(e.target.value);
              setBuildVariationCount(0);
            }}
            style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
            className="w-full min-h-[44px] border rounded-[8px] px-3 py-2 text-sm font-mono-tabular"
          />
        </div>
        <div className="sm:col-span-4">
          <label style={{ color: 'var(--mute)' }} className="text-xs block mb-1">
            Intended Workload Profile
          </label>
          <select
            value={assistantProfile}
            onChange={(e) => {
              setAssistantProfile(e.target.value);
              setBuildVariationCount(0);
            }}
            style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
            className="w-full min-h-[44px] border rounded-[8px] px-3 py-2 text-sm"
          >
            <option value="Gaming">Gaming (GPU & Frame Pacing Priority)</option>
            <option value="Office/Productivity">Office / Productivity (Cost-Efficient APU/CPU)</option>
            <option value="Content Creation">Content Creation (Multi-Core & RAM Priority)</option>
            <option value="Mixed/Balanced">Mixed Dual-Purpose (Balanced Tier Parity)</option>
          </select>
        </div>
        <div className="sm:col-span-2">
          <label style={{ color: 'var(--mute)' }} className="text-xs block mb-1">
            Platform
          </label>
          <select
            value={platformPreference}
            onChange={(e) => {
              setPlatformPreference(e.target.value);
              setBuildVariationCount(0);
            }}
            style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
            className="w-full min-h-[44px] border rounded-[8px] px-3 py-2 text-sm"
          >
            <option value="auto">Auto (Ryzen / Intel)</option>
            <option value="ryzen">Ryzen (AMD)</option>
            <option value="intel">Intel</option>
          </select>
        </div>
        <div className="sm:col-span-3">
          <button
            type="button"
            onClick={() => handleRunSmartBuildAssistant()}
            style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
            className="w-full min-h-[44px] py-2 px-3 rounded-[8px] text-xs font-medium uppercase tracking-wider hover:opacity-90"
          >
            Auto-Generate Rig
          </button>
        </div>
      </div>

      {assistantStatus && (
        <div
          style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
          className="p-3 rounded-[8px] border text-xs"
        >
          {assistantStatus}
        </div>
      )}
    </div>
  );

  const renderPaperSpecScannerCard = () => {
    const confirmedCount = ocrScanResults.filter((r) => r.confirmed && r.matchedPart).length;
    const avgConfidencePct =
      ocrScanResults.length > 0
        ? Math.round(
            (ocrScanResults.reduce((acc, r) => acc + Number(r.confidence || 0), 0) /
              ocrScanResults.length) *
              100
          )
        : 100;
    const isLowQuality = ocrScanResults.length > 0 && avgConfidencePct < 55;

    return (
      <div
        style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
        className="border rounded-[12px] p-5 text-left space-y-3"
      >
        <div
          style={{ borderColor: 'var(--line)' }}
          className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b pb-3"
        >
          <div>
            <span
              style={{ color: 'var(--link)' }}
              className="text-[12px] font-mono-tabular uppercase tracking-[0.18em] block"
            >
              PAPER SPEC SCANNER · OCR
            </span>
            <h3 style={{ color: 'var(--ink)' }} className="text-[17px] font-medium mt-0.5">
              Upload or Snap a Photo of Your Paper Spec Sheet
            </h3>
            <p style={{ color: 'var(--mute)' }} className="text-xs mt-0.5">
              Good light, flat page, whole text in frame, no glare.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {ocrText && (
              <button
                type="button"
                onClick={() => setShowRawOcrText((prev) => !prev)}
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                className="min-h-[44px] sm:min-h-0 px-3 py-1.5 rounded-[8px] border text-xs font-medium"
              >
                {showRawOcrText ? 'Hide OCR Text' : 'Edit OCR Text'}
              </button>
            )}
            {confirmedCount > 0 && (
              <button
                type="button"
                onClick={handleLoadConfirmedOcrParts}
                style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                className="min-h-[44px] sm:min-h-0 px-3 py-1.5 rounded-[8px] text-xs font-medium"
              >
                Load {confirmedCount} Confirmed Part{confirmedCount > 1 ? 's' : ''}
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3">
          <input
            type="file"
            accept="image/*"
            capture="environment"
            onChange={handleOcrScanImage}
            style={{ color: 'var(--mute)' }}
            className="text-xs file:mr-3 file:py-2 file:px-3 file:rounded-[8px] file:border file:border-[var(--line)] file:text-xs file:font-medium file:bg-[var(--bg)] file:text-[var(--ink)]"
          />
          {ocrLoading && (
            <span style={{ color: 'var(--link)' }} className="text-xs font-mono-tabular">
              {ocrProgress || 'Scanning spec sheet on-device...'}
            </span>
          )}
          {ocrError && (
            <span style={{ color: 'var(--fail)' }} className="text-xs">
              {ocrError}
            </span>
          )}
        </div>

        {isLowQuality && (
          <div
            style={getStatusBadgeStyle('warn')}
            className="p-2.5 rounded-[8px] border text-xs"
          >
            Scan quality is low — correct the text below or type the list.
          </div>
        )}

        {(showRawOcrText || isLowQuality) && (
          <div className="space-y-2">
            <textarea
              rows={3}
              value={ocrText}
              onChange={(e) => setOcrText(e.target.value)}
              placeholder="Type or paste part names line-by-line (e.g. Ryzen 5 5600, B550M, RX 6600)..."
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
              className="w-full border rounded-[8px] p-2.5 text-xs"
            />
            <button
              type="button"
              onClick={handleRematchEditedOcrText}
              style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
              className="min-h-[44px] sm:min-h-0 px-3 py-1.5 rounded-[8px] text-xs font-medium"
            >
              Re-Match Text
            </button>
          </div>
        )}

        {ocrScanResults.length > 0 && (
          <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
            {ocrScanResults.map((entry, idx) => {
              const confPct = Math.round(Number(entry.confidence || 0) * 100);
              return (
                <div
                  key={`ocr-line-${idx}`}
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                  className="p-3 rounded-[8px] border flex flex-col lg:flex-row lg:items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <p style={{ color: 'var(--mute)' }} className="text-[11px] truncate">
                      Scanned: "{entry.rawLine}" · {entry.reason} ({confPct}%)
                    </p>
                    <p style={{ color: 'var(--ink)' }} className="font-medium truncate">
                      {entry.matchedPart ? entry.matchedPart.name : 'No matching item'}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <span
                      style={getStatusBadgeStyle(entry.status === 'Matched' ? 'pass' : 'unknown')}
                      className="text-[11px] px-2 py-0.5 rounded border"
                    >
                      {entry.status}
                    </span>
                    <select
                      value={entry.matchedPart?.id || ''}
                      onChange={(e) => handleChangeOcrLinePart(idx, e.target.value)}
                      style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                      className="border rounded-[8px] px-2 py-1 text-xs max-w-[160px]"
                    >
                      <option value="">Change part...</option>
                      {allCatalogPool.slice(0, 40).map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={!entry.matchedPart}
                      onClick={() => handleToggleConfirmOcrLine(idx, true)}
                      style={
                        entry.confirmed && entry.matchedPart
                          ? getStatusBadgeStyle('pass')
                          : { borderColor: 'var(--line)', color: 'var(--ink)' }
                      }
                      className="min-h-[36px] px-2.5 py-1 rounded-[8px] border text-xs disabled:opacity-40"
                    >
                      Confirm
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleConfirmOcrLine(idx, false)}
                      style={{ borderColor: 'var(--line)', color: 'var(--mute)' }}
                      className="min-h-[36px] px-2.5 py-1 rounded-[8px] border text-xs"
                    >
                      Skip
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const renderRulesAndDiagnosticsShowcase = () => {
    const ruleMap = new Map(ruleResults.map((r) => [r.ruleId, r]));

    return (
      <div
        style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
        className="border rounded-[12px] p-4 text-left space-y-3"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <span
              style={{ color: 'var(--link)' }}
              className="text-[11px] font-mono-tabular uppercase tracking-[0.18em] block"
            >
              RULES REFERENCE
            </span>
            <h4 style={{ color: 'var(--ink)' }} className="text-[15px] font-medium">
              Rules & Diagnostics Reference
            </h4>
          </div>
          <button
            type="button"
            onClick={() => setShowRuleCatalogPanel((prev) => !prev)}
            style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
            className="min-h-[44px] sm:min-h-0 px-3 py-1.5 rounded-[8px] border text-xs font-medium shrink-0"
          >
            {showRuleCatalogPanel ? 'Hide Rules' : 'Show All Rules'}
          </button>
        </div>

        <div
          style={{ borderColor: 'var(--line)', color: 'var(--mute)' }}
          className="flex flex-wrap gap-2 text-[11px] border-t pt-2.5"
        >
          <span style={{ color: 'var(--ok)' }}>Pass: Rule satisfied</span>
          <span>·</span>
          <span style={{ color: 'var(--warm)' }}>Warn: Caution or inferred spec</span>
          <span>·</span>
          <span style={{ color: 'var(--fail)' }}>Fail: Incompatible pairing</span>
          <span>·</span>
          <span style={{ color: 'var(--mute)' }}>Unknown: Missing spec data</span>
        </div>

        {showRuleCatalogPanel && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
            {RULE_CATALOG.map((catRule) => {
              const live = ruleMap.get(catRule.id);
              const liveStatus = live?.status || 'unknown';
              return (
                <div
                  key={catRule.id}
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                  className="p-3 rounded-[8px] border text-xs space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span style={{ color: 'var(--ink)' }} className="font-medium">
                      {catRule.title}
                    </span>
                    <span
                      style={getStatusBadgeStyle(liveStatus)}
                      className="text-[10px] font-mono-tabular uppercase px-2 py-0.5 rounded border"
                    >
                      {liveStatus}
                    </span>
                  </div>
                  <p style={{ color: 'var(--mute)' }} className="text-[11px]">
                    {catRule.whatItChecks}
                  </p>
                  {live?.message && (
                    <p style={{ color: 'var(--ink)' }} className="text-[11px]">
                      Current: {live.message}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const renderRationaleAndCompareCards = () => {
    const activeChip = activeRule ? getRuleChipMeta(activeRule) : null;
    const effectiveBadgeLabel =
      isBuildIncomplete && activeChip?.badgeLabel?.toUpperCase() === 'VERIFIED'
        ? activePage === 'upgrade'
          ? 'Rig incomplete'
          : 'Build incomplete'
        : activeChip?.badgeLabel;

    const activeStatusKey =
      isBuildIncomplete && activeChip?.badgeLabel?.toUpperCase() === 'VERIFIED'
        ? 'warn'
        : activeRule?.status === 'unknown' || activeRule?.unverified
        ? 'unknown'
        : activeRule?.status === 'fail'
        ? 'fail'
        : activeRule?.status === 'warn' || activeRule?.dataSource === 'estimated'
        ? 'warn'
        : 'pass';

    return (
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 text-left">
        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
          className="border rounded-[12px] p-5 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <span
                style={{ color: 'var(--link)' }}
                className="text-[11px] font-mono-tabular uppercase tracking-[0.18em] block"
              >
                COMPATIBILITY CHECKLIST
              </span>
              <p style={{ color: 'var(--mute)' }} className="text-xs mt-0.5">
                Select any check below to inspect how parts were verified.
              </p>
            </div>
            {activeChip && (
              <span
                style={getStatusBadgeStyle(activeStatusKey)}
                className="text-[11px] px-2.5 py-0.5 rounded border uppercase shrink-0"
              >
                {effectiveBadgeLabel}
              </span>
            )}
          </div>

          {activeRule && activeChip ? (
            <div
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
              className="p-3.5 rounded-[8px] border space-y-1.5 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <p style={{ color: 'var(--ink)' }} className="font-medium">
                  {activeRule.title || activeRule.ruleId}
                </p>
                <span style={{ color: 'var(--mute)' }} className="text-[11px] font-mono-tabular">
                  {activeRule.ruleId}
                </span>
              </div>
              <p style={{ color: 'var(--ink)' }}>{activeRule.message || activeRule.detail}</p>
              {activeRule.dataSource && (
                <p style={{ color: 'var(--mute)' }} className="text-[11px] font-mono-tabular">
                  Source: {activeRule.dataSource}
                </p>
              )}
              {activeChip.whyItMatters && (
                <p style={{ color: 'var(--mute)' }} className="text-[11px]">
                  Why this matters: {activeChip.whyItMatters}
                </p>
              )}
              {activeRule.recommendation && (
                <p
                  style={{ color: activeRule.status === 'pass' ? 'var(--ok)' : 'var(--link)' }}
                  className="text-[11px] font-medium"
                >
                  {activeRule.status === 'pass'
                    ? activeRule.recommendation
                    : `Next Step: ${activeRule.recommendation}`}
                </p>
              )}
            </div>
          ) : (
            <p style={{ color: 'var(--mute)' }} className="text-xs">
              Select parts to inspect compatibility checks.
            </p>
          )}

          {ruleResults.length > 0 && (
            <div
              style={{ borderColor: 'var(--line)' }}
              className="flex flex-wrap gap-2 pt-3 border-t"
            >
              {ruleResults.map((rule) => {
                const chip = getRuleChipMeta(rule);
                const statusKey =
                  rule.status === 'fail'
                    ? 'fail'
                    : rule.status === 'warn' || rule.dataSource === 'estimated'
                    ? 'warn'
                    : rule.status === 'pass' && !rule.unverified
                    ? 'pass'
                    : 'unknown';
                const isSelectedRule = activeRule?.ruleId === rule.ruleId;
                return (
                  <button
                    key={rule.ruleId}
                    type="button"
                    onClick={() => setSelectedRuleId(rule.ruleId)}
                    style={{
                      ...getStatusBadgeStyle(statusKey),
                      borderWidth: '1px',
                      borderColor: isSelectedRule ? 'var(--link)' : getStatusBadgeStyle(statusKey).borderColor,
                    }}
                    className="min-h-[36px] px-2.5 py-1 rounded-[8px] text-[11px] flex items-center gap-1.5"
                  >
                    <span>{chip.label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
          className="border rounded-[12px] p-5 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <span
              style={{ color: 'var(--link)' }}
              className="text-[11px] font-mono-tabular uppercase tracking-[0.18em]"
            >
              COMPARE & SWAP
            </span>
            <select
              value={compareCategory}
              onChange={(e) => setCompareCategory(e.target.value)}
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
              className="border rounded-[8px] px-2.5 py-1 text-xs"
            >
              {CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {getCategoryLabel(cat)}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
            {comparisonItems.map((item) => {
              const isPicked = selectedBuild[compareCategory]?.id === item.id;
              const effectivePrice = getEffectiveItemPrice(compareCategory, item, selectedRamCount);
              return (
                <div
                  key={`cmp-${item.id}`}
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                  className="p-2.5 rounded-[8px] border flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <p style={{ color: 'var(--ink)' }} className="font-medium truncate">
                      {item.name}
                    </p>
                    <p style={{ color: 'var(--mute)' }} className="text-[11px] font-mono-tabular">
                      {peso(effectivePrice)} · Score: {item.hardware_score || 75}/100
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleSelectProduct(item)}
                    style={{
                      backgroundColor: isPicked ? 'var(--panel)' : 'var(--accent)',
                      borderColor: isPicked ? 'var(--ok)' : 'var(--accent)',
                      color: isPicked ? 'var(--ok)' : '#ffffff',
                    }}
                    className="min-h-[36px] px-3 py-1 rounded-[8px] border text-xs font-medium shrink-0"
                  >
                    {isPicked ? 'Selected' : 'Use'}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  };

  const renderCatalogList = (existingCategory = null) => {
    const activeStockCount = activeProducts.filter((p) => p.stock_status !== 'Sold Out').length;

    return (
      <div className="space-y-4">
        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
          className="border rounded-[12px] p-4 space-y-3"
        >
          <div className="flex flex-col md:flex-row gap-3 items-stretch md:items-center">
            <input
              type="text"
              placeholder="Search model, SKU, socket, PSU tier, specs..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              style={{
                backgroundColor: 'var(--panel)',
                borderColor: 'var(--line)',
                color: 'var(--ink)',
              }}
              className="flex-1 min-h-[44px] border rounded-[8px] px-3.5 py-2 text-sm"
            />

            {activePage !== 'upgrade' && (
              <div
                style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
                className="flex items-center p-1 rounded-[8px] border shrink-0 overflow-x-auto no-scrollbar"
              >
                <button
                  type="button"
                  onClick={() => setInventoryMode('active')}
                  style={{
                    backgroundColor: inventoryMode === 'active' ? 'var(--ok-bg)' : 'transparent',
                    color: inventoryMode === 'active' ? 'var(--ok)' : 'var(--mute)',
                  }}
                  className="min-h-[36px] px-3 py-1.5 rounded-[6px] text-xs font-medium whitespace-nowrap font-mono-tabular"
                >
                  Active stock · {activeStockCount}
                </button>
                <button
                  type="button"
                  onClick={() => setInventoryMode('preorder')}
                  style={{
                    backgroundColor: inventoryMode === 'preorder' ? 'var(--bg)' : 'transparent',
                    color: inventoryMode === 'preorder' ? 'var(--ink)' : 'var(--mute)',
                  }}
                  className="min-h-[36px] px-3 py-1.5 rounded-[6px] text-xs font-medium whitespace-nowrap font-mono-tabular"
                >
                  Pre-order · {preorderProducts.length}
                </button>
              </div>
            )}

            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              style={{
                backgroundColor: 'var(--panel)',
                borderColor: 'var(--line)',
                color: 'var(--ink)',
              }}
              className="min-h-[44px] border rounded-[8px] px-3 py-2 text-xs font-medium shrink-0"
            >
              <option value="price-asc">Price: Low to High</option>
              <option value="price-desc">Price: High to Low</option>
              <option value="rating">Hardware Rating</option>
            </select>
          </div>

          <div
            style={{ borderColor: 'var(--line)' }}
            className="flex items-center gap-2.5 pt-3 border-t overflow-x-auto no-scrollbar"
          >
            <select
              value={selectedBrand}
              onChange={(e) => setSelectedBrand(e.target.value)}
              style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)', color: 'var(--ink)' }}
              className="min-h-[38px] border rounded-[8px] px-2.5 py-1 text-xs shrink-0"
            >
              {brandsForActiveCategory.map((b) => (
                <option key={b} value={b}>
                  {b === 'All' ? 'All Brands' : b}
                </option>
              ))}
            </select>
            {formFactorsForActiveCategory.length > 1 && (
              <select
                value={selectedFormFactor}
                onChange={(e) => setSelectedFormFactor(e.target.value)}
                style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                className="min-h-[38px] border rounded-[8px] px-2.5 py-1 text-xs shrink-0"
              >
                {formFactorsForActiveCategory.map((ff) => (
                  <option key={ff} value={ff}>
                    {ff === 'All' ? 'All Form Factors' : ff}
                  </option>
                ))}
              </select>
            )}
            <div className="flex items-center gap-1.5 shrink-0">
              <input
                type="number"
                placeholder="Min ₱"
                value={minPrice}
                onChange={(e) => setMinPrice(e.target.value)}
                style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                className="w-24 min-h-[38px] border rounded-[8px] px-2.5 py-1 text-xs font-mono-tabular"
              />
              <input
                type="number"
                placeholder="Max ₱"
                value={maxPrice}
                onChange={(e) => setMaxPrice(e.target.value)}
                style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                className="w-24 min-h-[38px] border rounded-[8px] px-2.5 py-1 text-xs font-mono-tabular"
              />
            </div>
            <label
              style={{ color: 'var(--mute)' }}
              className="flex items-center gap-2 text-xs cursor-pointer shrink-0 ml-auto"
            >
              <input
                type="checkbox"
                checked={showSoldOut}
                onChange={(e) => setShowSoldOut(e.target.checked)}
              />
              <span>Show Sold Out</span>
            </label>
          </div>
        </div>

        <div
          className={
            activePage === 'builder' || activePage === 'upgrade'
              ? 'lg:max-h-[68dvh] lg:overflow-y-auto lg:overscroll-contain lg:pr-1 space-y-3'
              : 'space-y-3'
          }
        >
          {filteredProducts.length === 0 ? (
            <div
              style={{ borderColor: 'var(--line)', color: 'var(--mute)', backgroundColor: 'var(--panel)' }}
              className="p-8 text-center border border-dashed rounded-[12px] text-sm"
            >
              No components found matching your filter criteria.
            </div>
          ) : (
            filteredProducts.map((p) => renderProductRow(p, true, existingCategory))
          )}
        </div>
      </div>
    );
  };

  const renderBuildSummary = (showFocusButton = false) => (
    <div
      id="printable-quotation"
      style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
      className="border rounded-[12px] p-4"
    >
      <div
        style={{ borderColor: 'var(--line)' }}
        className="flex flex-wrap items-center justify-between gap-2 border-b pb-3 mb-3 print:hidden"
      >
        <div>
          <h3 style={{ color: 'var(--ink)' }} className="text-sm font-medium uppercase tracking-wider">
            System Build
          </h3>
          <p style={{ color: 'var(--mute)' }} className="text-xs font-mono-tabular">
            {selectedItems.length}/{CATEGORIES.length} components configured
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {showFocusButton && selectedItems.length > 0 && (
            <button
              type="button"
              onClick={() => setBuildFocused(true)}
              style={{ borderColor: 'var(--link)', color: 'var(--link)' }}
              className="min-h-[36px] px-2.5 py-1 border rounded-[8px] text-xs font-medium"
            >
              Focus
            </button>
          )}
          <button
            onClick={handleSaveCurrentBuild}
            disabled={savingBuild || selectedItems.length === 0}
            style={{ borderColor: 'var(--line)', color: 'var(--ink)' }}
            className="min-h-[36px] px-2.5 py-1 border rounded-[8px] text-xs font-medium disabled:opacity-40"
          >
            {savingBuild ? 'Saving...' : 'Save'}
          </button>
          <button
            onClick={() => setQuotationModalOpen(true)}
            disabled={selectedItems.length === 0}
            style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
            className="min-h-[36px] px-2.5 py-1 rounded-[8px] text-xs font-medium disabled:opacity-40"
          >
            Quotation
          </button>
          <button
            onClick={() => window.print()}
            disabled={selectedItems.length === 0}
            style={{ borderColor: 'var(--line)', color: 'var(--ink)' }}
            className="min-h-[36px] px-2.5 py-1 border rounded-[8px] text-xs font-medium disabled:opacity-40"
          >
            Print
          </button>
          <button
            onClick={handleClearBuild}
            style={{ color: 'var(--mute)' }}
            className="min-h-[36px] px-2 py-1 text-xs hover:opacity-80"
          >
            Reset
          </button>
        </div>
      </div>

      {isBuildIncomplete && (
        <div
          style={getStatusBadgeStyle('warn')}
          className="mb-3 px-3 py-2 rounded-[8px] border text-xs print:hidden"
        >
          {incompleteBadgeText}
        </div>
      )}

      <div className="space-y-1.5">
        {slotManifestRows.map((row) => (
          <div
            key={row.category}
            style={{ borderColor: 'var(--line)', backgroundColor: 'var(--bg)' }}
            className="px-2.5 py-2 rounded-[8px] border flex items-center justify-between gap-2 text-left"
          >
            <div className="min-w-0 flex-1 flex items-center gap-2">
              <span
                style={{ color: 'var(--mute)' }}
                className="text-[11px] font-mono-tabular uppercase shrink-0 w-14"
              >
                {row.shortLabel}
              </span>
              <p style={{ color: 'var(--ink)' }} className="text-xs font-medium truncate">
                {row.item ? (
                  row.item.name
                ) : (
                  <span style={{ color: 'var(--mute)' }} className="italic">
                    Unassigned
                  </span>
                )}
              </p>
              {row.isUnverified && (
                <span
                  style={getStatusBadgeStyle('warn')}
                  className="text-[10px] px-1.5 py-0.5 rounded border"
                >
                  unverified
                </span>
              )}
              {row.isMemory && row.item && (
                <div
                  style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
                  className="flex items-center gap-0.5 px-1 rounded border"
                >
                  {[1, 2, 4].map((count) => (
                    <button
                      key={count}
                      onClick={() => setSelectedRamCount(count)}
                      style={{
                        backgroundColor: selectedRamCount === count ? 'var(--accent)' : 'transparent',
                        color: selectedRamCount === count ? '#ffffff' : 'var(--mute)',
                      }}
                      className="px-1.5 py-0.5 text-[10px] font-mono-tabular rounded"
                    >
                      {count}x
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span style={{ color: 'var(--ink)' }} className="text-xs font-mono-tabular">
                {row.priceLabel}
              </span>
              {row.item && (
                <button
                  onClick={() => setSelectedBuild((prev) => ({ ...prev, [row.category]: null }))}
                  style={{ color: 'var(--mute)' }}
                  className="text-sm leading-none px-1 hover:opacity-75"
                >
                  ×
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      <div style={{ borderColor: 'var(--line)' }} className="mt-3 pt-3 border-t space-y-2.5">
        <div
          style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
          className="p-2.5 rounded-[8px] border space-y-2 print:hidden"
        >
          <div className="flex items-center justify-between gap-1">
            <div className="flex items-center gap-1">
              {['idle', 'load'].map((view) => (
                <button
                  key={view}
                  type="button"
                  onClick={() => setPowerDisplayView(view)}
                  style={{
                    backgroundColor: powerDisplayView === view ? 'var(--accent)' : 'transparent',
                    color: powerDisplayView === view ? '#ffffff' : 'var(--mute)',
                  }}
                  className="px-2 py-0.5 rounded text-[11px] font-medium"
                >
                  {view === 'idle' ? 'Idle' : 'Peak Load'}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1">
              {[false, true].map((oc) => (
                <button
                  key={String(oc)}
                  type="button"
                  onClick={() => setOverclockEnabled(oc)}
                  style={{
                    backgroundColor: overclockEnabled === oc ? 'var(--ok-bg)' : 'transparent',
                    color: overclockEnabled === oc ? 'var(--ok)' : 'var(--mute)',
                  }}
                  className="px-2 py-0.5 rounded text-[11px] font-medium"
                >
                  {oc ? 'Overclocked' : 'Stock'}
                </button>
              ))}
            </div>
          </div>

          <div className="flex justify-between items-center text-xs">
            <span style={{ color: 'var(--mute)' }}>
              {powerDisplaySummary.modeLabel}:{' '}
              <strong style={{ color: 'var(--ink)' }} className="font-mono-tabular font-medium">
                {powerDisplaySummary.displayedWatts}W
              </strong>
            </span>
            <span style={{ color: 'var(--mute)' }} className="text-[11px] font-mono-tabular">
              Rec PSU: {powerDisplaySummary.recommendedPsuWatts ? `${powerDisplaySummary.recommendedPsuWatts}W` : '--'}
            </span>
          </div>
          <div style={{ backgroundColor: 'var(--line)' }} className="h-1 rounded-full overflow-hidden">
            <div
              style={{
                width: `${powerDisplaySummary.loadPercent}%`,
                backgroundColor: powerDisplaySummary.isOverPsuCap ? 'var(--fail)' : 'var(--accent)',
              }}
              className="h-full"
            />
          </div>
        </div>

        <label
          style={{ color: 'var(--mute)' }}
          className="flex items-start gap-2 text-[11px] cursor-pointer print:hidden"
        >
          <input
            type="checkbox"
            checked={quoteConsentChecked}
            onChange={(e) => setQuoteConsentChecked(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            I agree to the{' '}
            <button
              type="button"
              onClick={() => setPrivacyModalOpen(true)}
              style={{ color: 'var(--link)' }}
              className="underline"
            >
              Data Privacy Notice (RA 10173)
            </button>{' '}
            for quotation export.
          </span>
        </label>

        {currentUser && (
          <label
            style={{ color: 'var(--mute)' }}
            className="flex items-start gap-2 text-[11px] cursor-pointer print:hidden"
          >
            <input
              type="checkbox"
              checked={saveConsentChecked}
              onChange={(e) => setSaveConsentChecked(e.target.checked)}
              className="mt-0.5"
            />
            <span>I consent to saving my build configuration under my account.</span>
          </label>
        )}

        <div className="flex justify-between items-center pt-1">
          <div>
            <p style={{ color: 'var(--ink)' }} className="text-xs font-medium leading-none">
              Total Estimate
            </p>
            <p style={{ color: 'var(--mute)' }} className="text-[11px] mt-1">
              Cash / Direct Retail (PHP)
            </p>
          </div>
          <p style={{ color: 'var(--ink)' }} className="text-[20px] font-medium font-mono-tabular">
            {peso(totalPrice)}
          </p>
        </div>
      </div>
    </div>
  );

  const renderUnifiedUpgradeListCard = (showFocusButton = false) => {
    const activeRigCount = unifiedUpgradeRows.filter((r) => Boolean(r.activeItem)).length;
    const selectedUpgradeCount = unifiedUpgradeRows.filter((r) => Boolean(r.upgradeItem)).length;

    return (
      <div
        id="printable-quotation"
        style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
        className="border rounded-[12px] p-4 text-left space-y-3"
      >
        <div
          style={{ borderColor: 'var(--line)' }}
          className="flex flex-wrap items-center justify-between gap-2 border-b pb-3 print:hidden"
        >
          <div>
            <span
              style={{ color: 'var(--link)' }}
              className="text-[11px] font-mono-tabular uppercase tracking-[0.18em] block"
            >
              UNIFIED UPGRADE & RIG LIST
            </span>
            <h3 style={{ color: 'var(--ink)' }} className="text-sm font-medium mt-0.5">
              System Build ({activeRigCount}/{CATEGORIES.length} slots · {selectedUpgradeCount} upgrade{selectedUpgradeCount === 1 ? '' : 's'})
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {showFocusButton && activeRigCount > 0 && (
              <button
                type="button"
                onClick={() => setUpgradeFocused(true)}
                style={{ borderColor: 'var(--link)', color: 'var(--link)' }}
                className="min-h-[36px] px-2.5 py-1 border rounded-[8px] text-xs font-medium"
              >
                Focus
              </button>
            )}
            <button
              onClick={handleSaveCurrentBuild}
              disabled={savingBuild || effectiveItems.length === 0}
              style={{ borderColor: 'var(--line)', color: 'var(--ink)' }}
              className="min-h-[36px] px-2.5 py-1 border rounded-[8px] text-xs font-medium disabled:opacity-40"
            >
              {savingBuild ? 'Saving...' : 'Save'}
            </button>
            <button
              onClick={() => setQuotationModalOpen(true)}
              disabled={effectiveItems.length === 0}
              style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
              className="min-h-[36px] px-2.5 py-1 rounded-[8px] text-xs font-medium disabled:opacity-40"
            >
              Quotation
            </button>
            <button
              onClick={() => window.print()}
              disabled={effectiveItems.length === 0}
              style={{ borderColor: 'var(--line)', color: 'var(--ink)' }}
              className="min-h-[36px] px-2.5 py-1 border rounded-[8px] text-xs font-medium disabled:opacity-40"
            >
              Print
            </button>
            <button
              type="button"
              onClick={() => {
                handleClearBuild();
                handleClearExistingPc();
              }}
              style={{ color: 'var(--mute)' }}
              className="min-h-[36px] px-2 py-1 text-xs"
            >
              Reset
            </button>
          </div>
        </div>

        {isBuildIncomplete && (
          <div
            style={getStatusBadgeStyle('warn')}
            className="px-3 py-2 rounded-[8px] border text-xs print:hidden"
          >
            {incompleteBadgeText}
          </div>
        )}

        <div className="space-y-1.5">
          {unifiedUpgradeRows.map((row) => {
            const displayPrice = row.upgradeItem
              ? peso(row.upgradeCost)
              : row.ownedItem
              ? 'Owned'
              : '--';

            const rowStatusStyle =
              row.isUpgraded || row.isAddedNew
                ? getStatusBadgeStyle('pass')
                : getStatusBadgeStyle('unknown');

            return (
              <div
                key={`upg-row-${row.category}`}
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                className="p-2.5 rounded-[8px] border flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span style={{ color: 'var(--mute)' }} className="text-[11px] font-mono-tabular uppercase">
                      {getCategoryLabel(row.category)}
                    </span>
                    <span
                      style={rowStatusStyle}
                      className="text-[10px] px-1.5 py-0.5 rounded border uppercase"
                    >
                      {row.statusLabel}
                    </span>
                    {row.isUnverified && (
                      <span
                        style={getStatusBadgeStyle('warn')}
                        className="text-[10px] px-1.5 py-0.5 rounded border"
                      >
                        unverified
                      </span>
                    )}
                  </div>

                  {row.isUpgraded ? (
                    <p style={{ color: 'var(--ink)' }} className="font-medium truncate">
                      <span style={{ color: 'var(--mute)' }} className="line-through mr-1.5">
                        {row.ownedItem.name}
                      </span>
                      <span style={{ color: 'var(--link)' }}>→ {row.upgradeItem.name}</span>
                    </p>
                  ) : (
                    <p style={{ color: 'var(--ink)' }} className="font-medium truncate">
                      {row.activeItem ? (
                        row.activeItem.name
                      ) : (
                        <span style={{ color: 'var(--mute)' }} className="italic">
                          Not set in current rig or upgrade
                        </span>
                      )}
                    </p>
                  )}
                </div>

                <div className="flex items-center justify-between sm:justify-end gap-2.5 shrink-0">
                  {row.category === 'Memory' && row.activeItem && (
                    <div
                      style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
                      className="flex items-center gap-0.5 px-1.5 py-0.5 rounded border"
                    >
                      {[1, 2, 4].map((count) => {
                        const activeCount = row.upgradeItem ? selectedRamCount : existingRamCount;
                        return (
                          <button
                            key={count}
                            type="button"
                            onClick={() => {
                              if (row.upgradeItem) setSelectedRamCount(count);
                              else setExistingRamCount(count);
                            }}
                            style={{
                              backgroundColor: activeCount === count ? 'var(--accent)' : 'transparent',
                              color: activeCount === count ? '#ffffff' : 'var(--mute)',
                            }}
                            className="px-1.5 text-[10px] font-mono-tabular rounded"
                          >
                            {count}x
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <span
                    style={{ color: row.upgradeItem ? 'var(--ink)' : 'var(--mute)' }}
                    className="font-mono-tabular text-xs"
                  >
                    {displayPrice}
                  </span>

                  {row.upgradeItem && (
                    <button
                      type="button"
                      onClick={() => setSelectedBuild((prev) => ({ ...prev, [row.category]: null }))}
                      style={{ color: 'var(--mute)' }}
                      className="text-sm leading-none px-1"
                      title="Remove selected upgrade"
                    >
                      ×
                    </button>
                  )}
                  {!row.upgradeItem && row.ownedItem && (
                    <button
                      type="button"
                      onClick={() => setExistingPc((prev) => ({ ...prev, [row.category]: null }))}
                      style={{ color: 'var(--mute)' }}
                      className="text-sm leading-none px-1"
                      title="Clear owned part"
                    >
                      ×
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div style={{ borderColor: 'var(--line)' }} className="pt-3 border-t space-y-2.5">
          <div
            style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
            className="p-2.5 rounded-[8px] border space-y-2 print:hidden"
          >
            <div className="flex items-center justify-between gap-1">
              <div className="flex items-center gap-1">
                {['idle', 'load'].map((view) => (
                  <button
                    key={view}
                    type="button"
                    onClick={() => setPowerDisplayView(view)}
                    style={{
                      backgroundColor: powerDisplayView === view ? 'var(--accent)' : 'transparent',
                      color: powerDisplayView === view ? '#ffffff' : 'var(--mute)',
                    }}
                    className="px-2 py-0.5 rounded text-[11px] font-medium"
                  >
                    {view === 'idle' ? 'Idle' : 'Peak Load'}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1">
                {[false, true].map((oc) => (
                  <button
                    key={String(oc)}
                    type="button"
                    onClick={() => setOverclockEnabled(oc)}
                    style={{
                      backgroundColor: overclockEnabled === oc ? 'var(--ok-bg)' : 'transparent',
                      color: overclockEnabled === oc ? 'var(--ok)' : 'var(--mute)',
                    }}
                    className="px-2 py-0.5 rounded text-[11px] font-medium"
                  >
                    {oc ? 'Overclocked' : 'Stock'}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex justify-between items-center text-xs">
              <span style={{ color: 'var(--mute)' }}>
                {powerDisplaySummary.modeLabel}:{' '}
                <strong style={{ color: 'var(--ink)' }} className="font-mono-tabular font-medium">
                  {powerDisplaySummary.displayedWatts}W
                </strong>
              </span>
              <span style={{ color: 'var(--mute)' }} className="text-[11px] font-mono-tabular">
                Rec PSU: {powerDisplaySummary.recommendedPsuWatts ? `${powerDisplaySummary.recommendedPsuWatts}W` : '--'}
              </span>
            </div>
            <div style={{ backgroundColor: 'var(--line)' }} className="h-1 rounded-full overflow-hidden">
              <div
                style={{
                  width: `${powerDisplaySummary.loadPercent}%`,
                  backgroundColor: powerDisplaySummary.isOverPsuCap ? 'var(--fail)' : 'var(--accent)',
                }}
                className="h-full"
              />
            </div>
          </div>

          <label
            style={{ color: 'var(--mute)' }}
            className="flex items-start gap-2 text-[11px] cursor-pointer print:hidden"
          >
            <input
              type="checkbox"
              checked={quoteConsentChecked}
              onChange={(e) => setQuoteConsentChecked(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              I agree to the{' '}
              <button
                type="button"
                onClick={() => setPrivacyModalOpen(true)}
                style={{ color: 'var(--link)' }}
                className="underline"
              >
                Data Privacy Notice (RA 10173)
              </button>{' '}
              for quotation export.
            </span>
          </label>

          {currentUser && (
            <label
              style={{ color: 'var(--mute)' }}
              className="flex items-start gap-2 text-[11px] cursor-pointer print:hidden"
            >
              <input
                type="checkbox"
                checked={saveConsentChecked}
                onChange={(e) => setSaveConsentChecked(e.target.checked)}
                className="mt-0.5"
              />
              <span>I consent to saving my upgrade configuration under my account.</span>
            </label>
          )}

          <div className="flex justify-between items-center pt-1">
            <div>
              <p style={{ color: 'var(--ink)' }} className="text-xs font-medium leading-none">
                Upgrade Cost Total
              </p>
              <p style={{ color: 'var(--mute)' }} className="text-[11px] mt-1">
                Owned parts marked Owned · Upgrades summed (PHP)
              </p>
            </div>
            <p style={{ color: 'var(--ink)' }} className="text-[20px] font-medium font-mono-tabular">
              {peso(totalPrice)}
            </p>
          </div>
        </div>
      </div>
    );
  };

  const renderNextUpgradeNotesCard = () => (
    <div
      style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
      className="border rounded-[12px] p-4 text-left space-y-3"
    >
      <div>
        <span
          style={{ color: 'var(--link)' }}
          className="text-[11px] font-mono-tabular uppercase tracking-[0.18em] block"
        >
          UPGRADE GUIDANCE
        </span>
        <h4 style={{ color: 'var(--ink)' }} className="text-[15px] font-medium mt-0.5">
          What to Upgrade Next
        </h4>
      </div>
      <div className="space-y-2">
        {nextUpgradeNotes.map((note, idx) => {
          const priorityKey =
            note.priority === 'high' ? 'fail' : note.priority === 'medium' ? 'warn' : 'pass';
          return (
            <div
              key={`upg-note-${idx}`}
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
              className="p-3 rounded-[8px] border text-xs space-y-1"
            >
              <div className="flex items-center justify-between gap-2">
                <p style={{ color: 'var(--ink)' }} className="font-medium">
                  {note.title}
                </p>
                <span
                  style={getStatusBadgeStyle(priorityKey)}
                  className="text-[10px] uppercase px-2 py-0.5 rounded border"
                >
                  {note.priority}
                </span>
              </div>
              <p style={{ color: 'var(--mute)' }} className="text-xs">
                {note.detail}
              </p>
              <p style={{ color: 'var(--link)' }} className="text-xs">
                Next step: {note.action}
              </p>
            </div>
          );
        })}
      </div>
    </div>
  );

  const renderRecommendationPanel = () => {
    const diagBadge = isBuildIncomplete
      ? activePage === 'upgrade'
        ? 'Rig incomplete'
        : 'Build incomplete'
      : recommendation.title || 'Verified';

    const scoreSummaryText =
      compatibilityScore === null
        ? 'Not enough data'
        : `Score ${compatibilityScore}% (${verificationCoverage.verified}/${verificationCoverage.total} verified)`;

    return (
      <div className="space-y-4">
        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
          className="border rounded-[12px] p-4 text-left"
        >
          <div className="flex justify-between items-center gap-2 text-xs mb-2">
            <span
              style={{ color: 'var(--mute)' }}
              className="uppercase tracking-[0.14em] text-[11px] font-mono-tabular"
            >
              Compatibility
            </span>
            <span style={{ color: 'var(--ink)' }} className="font-mono-tabular text-xs">
              {scoreSummaryText}
            </span>
          </div>
          <div style={{ backgroundColor: 'var(--line)' }} className="h-[4px] rounded-full overflow-hidden">
            <div
              style={{
                width: `${compatibilityScore ?? 0}%`,
                backgroundColor: 'var(--accent)',
              }}
              className="h-full"
            />
          </div>
        </div>

        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
          className="border rounded-[12px] p-4 text-left"
        >
          <span
            style={{ color: 'var(--link)' }}
            className="text-[11px] font-mono-tabular uppercase tracking-[0.18em] block"
          >
            PERFORMANCE TIER
          </span>
          <h4 style={{ color: 'var(--ink)' }} className="text-[15px] font-medium mt-0.5">
            {performanceTier.label}
          </h4>
          <p style={{ color: 'var(--mute)' }} className="text-xs mt-1 leading-relaxed">
            {performanceTier.description}
          </p>
          {bottleneckBalance?.message && (
            <p style={{ color: 'var(--ink)' }} className="text-xs mt-1.5">
              {bottleneckBalance.message}
            </p>
          )}
        </div>

        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
          className="border rounded-[12px] p-4 text-left space-y-3"
        >
          <div
            style={{ borderColor: 'var(--line)' }}
            className="flex justify-between items-center pb-2.5 border-b gap-2"
          >
            <span
              style={{ color: 'var(--mute)' }}
              className="text-[11px] font-mono-tabular uppercase tracking-[0.18em]"
            >
              SYSTEM DIAGNOSTICS
            </span>
            <span
              style={getStatusBadgeStyle(isBuildIncomplete ? 'warn' : 'pass')}
              className="text-[10px] px-2 py-0.5 rounded border uppercase"
            >
              {diagBadge}
            </span>
          </div>

          {isBuildIncomplete && (
            <div
              style={getStatusBadgeStyle('warn')}
              className="p-2.5 rounded-[8px] border text-xs"
            >
              {incompleteBadgeText}
            </div>
          )}

          {actionableIssues.length === 0 ? (
            <p style={{ color: 'var(--mute)' }} className="text-xs leading-relaxed whitespace-pre-line">
              {isBuildIncomplete
                ? 'Rig is incomplete; select or add missing core components (including PSU) so full compatibility and power headroom can be verified.'
                : recommendation.summary}
            </p>
          ) : (
            <div className="space-y-2">
              {actionableIssues.map((issue, idx) => {
                const issueStatusKey = issue.unverified
                  ? 'unknown'
                  : issue.severity === 'fail' || issue.severity === 'error'
                  ? 'fail'
                  : 'warn';
                return (
                  <div
                    key={issue.id || idx}
                    onClick={() => setSelectedRuleId(issue.id)}
                    style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                    className="p-3 rounded-[8px] border cursor-pointer text-xs space-y-1"
                  >
                    <div className="flex justify-between items-center">
                      <span style={{ color: 'var(--mute)' }} className="text-[11px] font-mono-tabular uppercase">
                        {getCategoryLabel(issue.category)}
                      </span>
                      <span
                        style={getStatusBadgeStyle(issueStatusKey)}
                        className="text-[10px] uppercase px-2 py-0.5 rounded border"
                      >
                        {issue.unverified ? 'unknown' : issue.severity}
                      </span>
                    </div>
                    <p style={{ color: 'var(--ink)' }} className="font-medium">
                      {issue.title}
                    </p>
                    <p style={{ color: 'var(--mute)' }} className="text-xs">
                      {issue.message}
                    </p>
                    <p style={{ color: 'var(--link)' }} className="text-xs">
                      Fix: {issue.action}
                    </p>
                  </div>
                );
              })}
            </div>
          )}

          {unknownCatalogIssues.length > 0 && (
            <div style={{ borderColor: 'var(--line)' }} className="pt-2 border-t">
              <button
                type="button"
                onClick={() => setShowUnknownRules((prev) => !prev)}
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--mute)' }}
                className="w-full min-h-[40px] flex items-center justify-between px-3 py-1.5 rounded-[8px] border text-xs"
              >
                <span>Missing Catalog Spec Checks ({unknownCatalogIssues.length} unknown)</span>
                <span>{showUnknownRules ? 'Hide' : 'Show'}</span>
              </button>
            </div>
          )}
        </div>

        {renderRulesAndDiagnosticsShowcase()}
      </div>
    );
  };

  const renderFloatingMobileBar = () => {
    if (activePage !== 'builder' && activePage !== 'upgrade') return null;
    return (
      <div
        style={{
          position: 'fixed',
          bottom: 'max(12px, env(safe-area-inset-bottom, 0px))',
          left: '16px',
          right: '16px',
          zIndex: 85,
          backgroundColor: 'var(--panel)',
          borderColor: 'var(--line)',
        }}
        className="lg:hidden border rounded-[12px] p-3 px-4 flex justify-between items-center mobile-bottom-bar print:hidden"
      >
        <div className="text-left">
          <span style={{ color: 'var(--mute)' }} className="text-[11px] uppercase block">
            {activePage === 'upgrade'
              ? 'Upgrade Cost'
              : `Total (${selectedItems.length}/${CATEGORIES.length})`}
          </span>
          <p style={{ color: 'var(--ink)' }} className="text-[18px] font-medium font-mono-tabular leading-tight">
            {peso(totalPrice)}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowMobileDrawer(true)}
          style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
          className="min-h-[44px] px-4 py-2 rounded-[8px] text-xs font-medium uppercase tracking-wider"
        >
          {activePage === 'upgrade' ? 'Inspect Rig' : 'View Build'}
        </button>
      </div>
    );
  };

  const renderMobileManifestDrawer = () => {
    if (!showMobileDrawer) return null;
    const drawerScoreLabel =
      compatibilityScore === null
        ? 'Not enough data'
        : `Score ${compatibilityScore}% (${verificationCoverage.verified}/${verificationCoverage.total} verified)`;

    return (
      <div
        style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
        className="lg:hidden fixed inset-0 z-[90] flex flex-col justify-end print:hidden"
      >
        <div
          style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
          className="border-t rounded-t-[14px] max-h-[85vh] flex flex-col bb-safe-bottom"
        >
          <div
            style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
            className="p-4 border-b flex items-center justify-between gap-2"
          >
            <h3 style={{ color: 'var(--ink)' }} className="text-sm font-medium">
              {activePage === 'upgrade'
                ? 'Upgrade Rig & Diagnostics'
                : `System Build (${selectedItems.length}/${CATEGORIES.length})`}{' '}
              · {drawerScoreLabel}
            </h3>
            <button
              type="button"
              onClick={() => setShowMobileDrawer(false)}
              style={{ borderColor: 'var(--line)', color: 'var(--ink)', backgroundColor: 'var(--bg)' }}
              className="min-h-[44px] px-3 py-1.5 rounded-[8px] border text-xs font-medium"
            >
              Close
            </button>
          </div>
          <div className="p-4 overflow-y-auto space-y-4">
            {activePage === 'upgrade' ? (
              <>
                {renderUnifiedUpgradeListCard(false)}
                {renderNextUpgradeNotesCard()}
              </>
            ) : (
              renderBuildSummary(false)
            )}
            {renderRecommendationPanel()}
          </div>
        </div>
      </div>
    );
  };

  const renderHomePage = () => {
    const availableActiveCount = activeProducts.filter((p) => p.stock_status !== 'Sold Out').length;

    const entryPaths = [
      {
        label: 'NEW DESKTOP',
        title: 'Plan a PC at Your Own Pace',
        desc: 'Set a target budget and workload profile—or pick components one by one with live rule-based compatibility verification.',
        cta: 'Open Smart Builder',
        onClick: () => setActivePage('builder'),
      },
      {
        label: 'EXISTING RIG',
        title: 'Check Upgrades Before You Buy',
        desc: 'Enter your current hardware to see which upgrades fit your motherboard, case, and power supply safely.',
        cta: 'Check an Upgrade',
        onClick: () => setActivePage('upgrade'),
      },
      {
        label: 'PARTS & PRICING',
        title: 'Browse Live Stock & Quotes',
        desc: 'Compare specs, inspect active and pre-order stock, and generate a clean itemized quotation.',
        cta: 'Browse Inventory',
        onClick: () => setActivePage('products'),
      },
    ];

    return (
      <div className="space-y-7 text-left">
        <section
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
          className="border rounded-[12px] p-6 sm:p-8"
        >
          <span
            style={{ color: 'var(--link)' }}
            className="text-[12px] font-mono-tabular uppercase tracking-[0.18em] block"
          >
            GUIDED PC WORKSHOP {realtimeConnected ? '· LIVE INVENTORY' : ''}
          </span>
          <h1
            style={{ color: 'var(--ink)' }}
            className="text-[28px] sm:text-[32px] font-medium tracking-[-0.01em] mt-2 leading-tight"
          >
            PC Building & Upgrading, Made Clear and Verifiable.
          </h1>
          <p style={{ color: 'var(--mute)' }} className="text-[15px] mt-3 max-w-3xl leading-relaxed">
            ByteBuild is your guided PC workshop and parts assistant. Plan a first desktop, evaluate upgrades for an existing machine, or browse current stock and pricing with transparent rule-based checks.
          </p>

          <div className="mt-6 flex flex-wrap gap-3">
            <button
              onClick={() => setActivePage('builder')}
              style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
              className="min-h-[44px] px-4 py-2.5 rounded-[8px] text-xs font-medium uppercase tracking-wider hover:opacity-90"
            >
              Start a Build
            </button>
            <button
              onClick={() => setActivePage('upgrade')}
              style={{
                backgroundColor: 'var(--panel)',
                borderColor: 'var(--line)',
                color: 'var(--ink)',
              }}
              className="min-h-[44px] px-4 py-2.5 rounded-[8px] border text-xs font-medium uppercase tracking-wider hover:opacity-85"
            >
              Check an Upgrade
            </button>
            <button
              onClick={() => setActivePage('products')}
              style={{
                backgroundColor: 'var(--panel)',
                borderColor: 'var(--line)',
                color: 'var(--ink)',
              }}
              className="min-h-[44px] px-4 py-2.5 rounded-[8px] border text-xs font-medium uppercase tracking-wider hover:opacity-85"
            >
              Explore Inventory
            </button>
          </div>

          <p style={{ color: 'var(--mute)' }} className="text-xs mt-5 font-mono-tabular">
            {availableActiveCount} In-Stock Parts · {preorderProducts.length} Pre-Order Items · {referenceParts.length} Reference Parts
          </p>
        </section>

        <section className="space-y-3">
          <div>
            <h2 style={{ color: 'var(--ink)' }} className="text-[18px] font-medium tracking-[-0.01em]">
              Where Would You Like to Start?
            </h2>
            <p style={{ color: 'var(--mute)' }} className="text-sm">
              Choose the workflow that matches your goal today.
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {entryPaths.map((path) => (
              <div
                key={path.title}
                style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
                className="border rounded-[12px] p-5 flex flex-col justify-between gap-4"
              >
                <div className="space-y-1.5">
                  <span
                    style={{ color: 'var(--link)' }}
                    className="text-[11px] font-mono-tabular uppercase tracking-[0.18em] block"
                  >
                    {path.label}
                  </span>
                  <h3 style={{ color: 'var(--ink)' }} className="text-[17px] font-medium">
                    {path.title}
                  </h3>
                  <p style={{ color: 'var(--mute)' }} className="text-sm leading-relaxed">
                    {path.desc}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={path.onClick}
                  style={{
                    backgroundColor: 'var(--bg)',
                    borderColor: 'var(--line)',
                    color: 'var(--ink)',
                  }}
                  className="w-full min-h-[44px] py-2 px-3 rounded-[8px] border text-xs font-medium hover:opacity-85"
                >
                  {path.cta}
                </button>
              </div>
            ))}
          </div>
        </section>

        <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div
            style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
            className="border rounded-[12px] p-5 space-y-1.5"
          >
            <span
              style={{ color: 'var(--ok)' }}
              className="text-[11px] font-mono-tabular uppercase tracking-[0.18em]"
            >
              BUILT-IN CHECKS
            </span>
            <h3 style={{ color: 'var(--ink)' }} className="text-[16px] font-medium">
              No Mismatched Parts
            </h3>
            <p style={{ color: 'var(--mute)' }} className="text-sm leading-relaxed">
              Validates CPU sockets, DDR generations, display output, and physical clearances before finalizing.
            </p>
          </div>
          <div
            style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
            className="border rounded-[12px] p-5 space-y-1.5"
          >
            <span
              style={{ color: 'var(--link)' }}
              className="text-[11px] font-mono-tabular uppercase tracking-[0.18em]"
            >
              POWER & VALUE
            </span>
            <h3 style={{ color: 'var(--ink)' }} className="text-[16px] font-medium">
              Transparent Wattage & Tiering
            </h3>
            <p style={{ color: 'var(--mute)' }} className="text-sm leading-relaxed">
              Estimates idle and peak wattage alongside PSU headroom and SPL reliability tiers.
            </p>
          </div>
          <div
            style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
            className="border rounded-[12px] p-5 space-y-1.5"
          >
            <span
              style={{ color: 'var(--warm)' }}
              className="text-[11px] font-mono-tabular uppercase tracking-[0.18em]"
            >
              READY TO SHARE
            </span>
            <h3 style={{ color: 'var(--ink)' }} className="text-[16px] font-medium">
              Save or Export Quotes
            </h3>
            <p style={{ color: 'var(--mute)' }} className="text-sm leading-relaxed">
              Save builds to your account or export an itemized quotation summary whenever ready.
            </p>
          </div>
        </section>

        <div className="space-y-3">
          <span
            style={{ color: 'var(--mute)' }}
            className="text-[12px] font-mono-tabular uppercase tracking-[0.18em] block"
          >
            BROWSE BY COMPONENT CATEGORY
          </span>
          {renderCategoryNavStrip()}
        </div>
      </div>
    );
  };

  const renderInventoryPage = () => {
    const liveAvailableCount = activeProducts.filter((p) => p.stock_status !== 'Sold Out').length;

    return (
      <div className="space-y-6 text-left">
        <div className="space-y-1.5">
          <span
            style={{ color: 'var(--link)' }}
            className="text-[12px] font-mono-tabular uppercase tracking-[0.18em] block"
          >
            SHOP INVENTORY · LIVE STOCK
          </span>
          <h1
            style={{ color: 'var(--ink)' }}
            className="text-[30px] font-medium tracking-[-0.01em] leading-tight"
          >
            Parts, in stock and ready to build
          </h1>
          <p style={{ color: 'var(--mute)' }} className="text-[15px]">
            {liveAvailableCount} items available. Filter by category, check specs, add to your build.
          </p>
        </div>

        {renderCategoryNavStrip()}
        {renderCatalogList()}
      </div>
    );
  };

  const renderBuilderPage = () => {
    const focusScoreLabel =
      compatibilityScore === null
        ? 'Not enough data'
        : `Score ${compatibilityScore}% (${verificationCoverage.verified}/${verificationCoverage.total} verified)`;

    if (buildFocused) {
      return (
        <section id="build-focus" ref={focusViewRef} className="bb-window-enter space-y-6">
          <div
            style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
            className="border rounded-[12px] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 print:hidden"
          >
            <div className="text-left">
              <span
                style={{ color: 'var(--link)' }}
                className="text-[12px] font-mono-tabular uppercase tracking-[0.18em] block"
              >
                BUILD FOCUS MODE
              </span>
              <h2 style={{ color: 'var(--ink)' }} className="text-[17px] font-medium mt-0.5">
                {selectedItems.length}/{CATEGORIES.length} Components Selected · {focusScoreLabel} · Total: {peso(totalPrice)}
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {isBuildIncomplete && (
                <span
                  style={getStatusBadgeStyle('warn')}
                  className="text-xs px-2.5 py-1 rounded-[8px] border"
                >
                  {incompleteBadgeText}
                </span>
              )}
              {hasAnyUnverifiedPart && (
                <span
                  style={getStatusBadgeStyle('warn')}
                  className="text-xs px-2.5 py-1 rounded-[8px] border"
                >
                  unverified
                </span>
              )}
              <button
                type="button"
                onClick={() => setBuildFocused(false)}
                style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                className="min-h-[44px] px-3.5 py-1.5 rounded-[8px] text-xs font-medium uppercase tracking-wider"
              >
                Expand Parts Catalog / Edit Build
              </button>
            </div>
          </div>
          <div className="print:hidden">{renderSmartBuildAssistantBar()}</div>
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div className="lg:col-span-6">{renderBuildSummary(false)}</div>
            <div className="lg:col-span-6 print:hidden">{renderRecommendationPanel()}</div>
          </div>
          <div className="print:hidden">{renderRationaleAndCompareCards()}</div>
        </section>
      );
    }

    return (
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-8 space-y-6">
          {renderSmartBuildAssistantBar()}
          {renderPaperSpecScannerCard()}
          {renderCategoryNavStrip()}
          {renderCatalogList()}
        </div>
        <aside className="hidden lg:block lg:col-span-4 space-y-4 lg:sticky lg:top-20 lg:max-h-[calc(100vh-5.5rem)] lg:overflow-y-auto pr-1">
          {renderBuildSummary(true)}
          {renderRecommendationPanel()}
        </aside>
      </section>
    );
  };

  const renderUpgradePage = () => {
    const focusScoreLabel =
      compatibilityScore === null
        ? 'Not enough data'
        : `Score ${compatibilityScore}% (${verificationCoverage.verified}/${verificationCoverage.total} verified)`;

    const upgradeModeBar = (
      <div
        style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
        className="border rounded-[12px] p-3 flex flex-wrap gap-2 items-center print:hidden"
      >
        <button
          type="button"
          onClick={() => setUpgradeMode('reference')}
          style={{
            backgroundColor: upgradeMode === 'reference' ? 'var(--accent)' : 'var(--bg)',
            borderColor: upgradeMode === 'reference' ? 'var(--accent)' : 'var(--line)',
            color: upgradeMode === 'reference' ? '#ffffff' : 'var(--mute)',
          }}
          className="flex-1 min-h-[44px] py-2 px-3 rounded-[8px] border text-xs font-medium"
        >
          1. Select Current Hardware
        </button>
        <button
          type="button"
          onClick={() => setUpgradeMode('shop')}
          style={{
            backgroundColor: upgradeMode === 'shop' ? 'var(--accent)' : 'var(--bg)',
            borderColor: upgradeMode === 'shop' ? 'var(--accent)' : 'var(--line)',
            color: upgradeMode === 'shop' ? '#ffffff' : 'var(--mute)',
          }}
          className="flex-1 min-h-[44px] py-2 px-3 rounded-[8px] border text-xs font-medium"
        >
          2. Choose Shop Upgrades
        </button>
        <button
          type="button"
          onClick={() => setCustomModalOpen(true)}
          style={getStatusBadgeStyle('warn')}
          className="min-h-[44px] py-2 px-3 rounded-[8px] border text-xs font-medium"
        >
          + Custom Owned Part
        </button>
      </div>
    );

    if (upgradeFocused) {
      return (
        <section id="upgrade-focus" ref={focusViewRef} className="bb-window-enter space-y-6">
          <div
            style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
            className="border rounded-[12px] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 print:hidden"
          >
            <div className="text-left">
              <span
                style={{ color: 'var(--link)' }}
                className="text-[12px] font-mono-tabular uppercase tracking-[0.18em] block"
              >
                UPGRADE FOCUS MODE
              </span>
              <h2 style={{ color: 'var(--ink)' }} className="text-[17px] font-medium mt-0.5">
                {effectiveItems.length}/{CATEGORIES.length} Rig Slots Configured · {focusScoreLabel} · Upgrade Total: {peso(totalPrice)}
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {isBuildIncomplete && (
                <span
                  style={getStatusBadgeStyle('warn')}
                  className="text-xs px-2.5 py-1 rounded-[8px] border"
                >
                  {incompleteBadgeText}
                </span>
              )}
              {hasAnyUnverifiedPart && (
                <span
                  style={getStatusBadgeStyle('warn')}
                  className="text-xs px-2.5 py-1 rounded-[8px] border"
                >
                  unverified
                </span>
              )}
              <button
                type="button"
                onClick={() => setUpgradeFocused(false)}
                style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                className="min-h-[44px] px-3.5 py-1.5 rounded-[8px] text-xs font-medium uppercase tracking-wider"
              >
                Expand Parts Catalog / Edit Rig
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div className="lg:col-span-6 space-y-4">
              {renderUnifiedUpgradeListCard(false)}
              <div className="print:hidden">{renderNextUpgradeNotesCard()}</div>
            </div>
            <div className="lg:col-span-6 print:hidden">{renderRecommendationPanel()}</div>
          </div>

          <div className="print:hidden">{renderRationaleAndCompareCards()}</div>
        </section>
      );
    }

    return (
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-8 space-y-6">
          {upgradeModeBar}
          {renderCategoryNavStrip()}
          {renderCatalogList(activeTab)}
        </div>
        <aside className="hidden lg:block lg:col-span-4 space-y-4 lg:sticky lg:top-20 lg:max-h-[calc(100vh-5.5rem)] lg:overflow-y-auto pr-1">
          {renderUnifiedUpgradeListCard(true)}
          {renderNextUpgradeNotesCard()}
          {renderRecommendationPanel()}
        </aside>
      </section>
    );
  };

  const renderOcrLabPanel = () => (
    <div
      style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
      className="border rounded-[12px] p-5 space-y-4 text-xs"
    >
      <div
        style={{ borderColor: 'var(--line)' }}
        className="flex justify-between items-center border-b pb-3"
      >
        <div>
          <span
            style={{ color: 'var(--link)' }}
            className="text-[11px] font-mono-tabular uppercase tracking-[0.18em] block"
          >
            ADMIN OCR LAB
          </span>
          <h4 style={{ color: 'var(--ink)' }} className="text-[16px] font-medium mt-0.5">
            Ground-Truth Accuracy & CSV Export
          </h4>
        </div>
        {ocrLabMetrics && (
          <button
            type="button"
            onClick={handleExportOcrLabCsv}
            style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
            className="min-h-[38px] px-3 py-1.5 rounded-[8px] font-medium"
          >
            Export CSV
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <label style={{ color: 'var(--mute)' }} className="block mb-1.5">
            Ground-Truth Text (one item per line)
          </label>
          <textarea
            rows={4}
            value={ocrLabTruth}
            onChange={(e) => setOcrLabTruth(e.target.value)}
            style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
            className="w-full border rounded-[8px] p-2.5"
          />
        </div>
        <div>
          <label style={{ color: 'var(--mute)' }} className="block mb-1.5">
            Test Image
          </label>
          <input type="file" accept="image/*" onChange={handleRunOcrLabImage} style={{ color: 'var(--mute)' }} />
          {ocrLabRunning && (
            <p style={{ color: 'var(--link)' }} className="mt-1.5">
              Running OCR Lab...
            </p>
          )}
          {ocrLabMetrics && (
            <div
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
              className="mt-2 p-3 rounded-[8px] border space-y-1 font-mono-tabular"
            >
              <p>Char Accuracy: {ocrLabMetrics.charAccuracy}%</p>
              <p>
                Line Match Rate: {ocrLabMetrics.lineMatchRate}% ({ocrLabMetrics.matchedLineCount}/
                {ocrLabMetrics.truthLinesCount})
              </p>
            </div>
          )}
        </div>
      </div>

      {ocrLabOutput && (
        <pre
          style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
          className="p-3 rounded-[8px] border whitespace-pre-wrap"
        >
          {ocrLabOutput}
        </pre>
      )}
    </div>
  );

  const renderAdminPage = () => {
    if (!canAccessAdmin) {
      return (
        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
          className="max-w-md mx-auto border rounded-[12px] p-6 text-left"
        >
          <div className="flex justify-between items-center mb-1">
            <span
              style={{ color: 'var(--link)' }}
              className="text-[11px] font-mono-tabular uppercase tracking-[0.18em]"
            >
              RESTRICTED STAFF PORTAL
            </span>
            <button
              onClick={() => setActivePage('home')}
              style={{ color: 'var(--mute)' }}
              className="text-xs hover:opacity-80"
            >
              ← Exit
            </button>
          </div>
          <h3 style={{ color: 'var(--ink)' }} className="text-[20px] font-medium mb-1">
            Administrator Console Lock
          </h3>
          <p style={{ color: 'var(--mute)' }} className="text-xs mb-4">
            {ADMIN_PIN
              ? 'Enter the configured workshop admin PIN or sign in with an authorized admin account.'
              : 'No PIN configured; sign in with an authorized administrator email account to access this console.'}
          </p>

          {ADMIN_PIN && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (adminPinInput === ADMIN_PIN) {
                  setAdminUnlocked(true);
                  setAdminPinInput('');
                } else {
                  alert('Invalid Administrator PIN.');
                }
              }}
              className="space-y-3"
            >
              <div>
                <label style={{ color: 'var(--mute)' }} className="text-xs block mb-1">
                  Workshop Admin PIN
                </label>
                <input
                  type="password"
                  required
                  autoComplete="off"
                  value={adminPinInput}
                  onChange={(e) => setAdminPinInput(e.target.value)}
                  placeholder="Enter PIN"
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                  className="w-full min-h-[44px] border rounded-[8px] px-3 py-2 text-xs"
                />
              </div>
              <button
                type="submit"
                style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                className="w-full min-h-[44px] py-2 rounded-[8px] text-xs font-medium uppercase tracking-wider"
              >
                Unlock Console
              </button>
            </form>
          )}
        </div>
      );
    }

    const currentAdminDataset =
      adminSection === 'reference'
        ? referenceParts
        : adminTableSource === 'preorder'
        ? preorderProducts
        : activeProducts;

    const currentAdminTableName =
      adminSection === 'reference'
        ? REFERENCE_TABLE
        : adminTableSource === 'preorder'
        ? PREORDER_TABLE
        : ACTIVE_TABLE;

    const filteredAdminItems = filterAdminRecords(currentAdminDataset, {
      categoryFilter: adminCategoryFilter,
      searchQuery: adminSearch,
    });

    return (
      <div className="space-y-6 text-left">
        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
          className="border rounded-[12px] p-5 flex flex-col md:flex-row md:items-center justify-between gap-4"
        >
          <div>
            <span
              style={{ color: 'var(--link)' }}
              className="text-[11px] font-mono-tabular uppercase tracking-[0.18em] block"
            >
              ADMINISTRATOR CONSOLE
            </span>
            <h1 style={{ color: 'var(--ink)' }} className="text-[24px] font-medium tracking-[-0.01em] mt-0.5">
              Catalog, Reference DB, DSS Rules & Quotations
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {[
              { id: 'catalog', label: `Catalog (${activeProducts.length + preorderProducts.length})` },
              { id: 'reference', label: `Reference DB (${referenceParts.length})` },
              { id: 'rules', label: 'DSS Rules' },
              { id: 'quotations', label: 'Quotations' },
              { id: 'ocrlab', label: 'OCR Lab' },
            ].map((tab) => {
              const active = adminSection === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() => setAdminSection(tab.id)}
                  style={{
                    backgroundColor: active ? 'var(--bg)' : 'transparent',
                    borderColor: active ? 'var(--link)' : 'var(--line)',
                    color: active ? 'var(--ink)' : 'var(--mute)',
                  }}
                  className="min-h-[38px] px-3 py-1.5 rounded-[8px] border text-xs font-medium"
                >
                  {tab.label}
                </button>
              );
            })}
            <button
              type="button"
              onClick={handleAdminLogout}
              style={getStatusBadgeStyle('fail')}
              className="min-h-[38px] px-3 py-1.5 rounded-[8px] border text-xs font-medium uppercase"
            >
              Lock & Exit
            </button>
          </div>
        </div>

        {(adminSection === 'catalog' || adminSection === 'reference') && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div
              style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
              className="lg:col-span-4 border rounded-[12px] p-5 space-y-3 text-xs"
            >
              <h3 style={{ color: 'var(--ink)' }} className="text-[16px] font-medium">
                {adminSection === 'reference' ? 'Add Reference Component' : 'Add Catalog Component'}
              </h3>
              <form
                onSubmit={(e) =>
                  handleAdminAddItem(e, adminSection === 'reference' ? 'reference' : 'catalog')
                }
                className="space-y-2.5"
              >
                <input
                  type="text"
                  required
                  value={newItemForm.name}
                  onChange={(e) => setNewItemForm((p) => ({ ...p, name: e.target.value }))}
                  placeholder="Component Name *"
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                  className="w-full min-h-[40px] border rounded-[8px] px-3 py-1.5"
                />
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={newItemForm.brand}
                    onChange={(e) => setNewItemForm((p) => ({ ...p, brand: e.target.value }))}
                    placeholder="Brand"
                    style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                    className="w-full min-h-[40px] border rounded-[8px] px-3 py-1.5"
                  />
                  <select
                    value={newItemForm.category}
                    onChange={(e) => setNewItemForm((p) => ({ ...p, category: e.target.value }))}
                    style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                    className="w-full min-h-[40px] border rounded-[8px] px-3 py-1.5"
                  >
                    {CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
                {adminSection === 'catalog' && (
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="number"
                      required
                      value={newItemForm.price}
                      onChange={(e) => setNewItemForm((p) => ({ ...p, price: e.target.value }))}
                      placeholder="Retail Price (PHP) *"
                      style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                      className="w-full min-h-[40px] border rounded-[8px] px-3 py-1.5 font-mono-tabular"
                    />
                    <select
                      value={newItemForm.stock_status}
                      onChange={(e) => setNewItemForm((p) => ({ ...p, stock_status: e.target.value }))}
                      style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                      className="w-full min-h-[40px] border rounded-[8px] px-3 py-1.5"
                    >
                      <option value="In Stock">In Stock</option>
                      <option value="Pre-Order">Pre-Order</option>
                      <option value="Sold Out">Sold Out</option>
                    </select>
                  </div>
                )}
                <div className="flex gap-1.5">
                  <input
                    type="url"
                    maxLength={500}
                    value={newItemForm.product_url}
                    onChange={(e) => setNewItemForm((p) => ({ ...p, product_url: e.target.value }))}
                    placeholder="Official Product URL (https://...)"
                    style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                    className="flex-1 min-h-[40px] border rounded-[8px] px-3 py-1.5"
                  />
                  {newItemForm.product_url && (
                    <button
                      type="button"
                      onClick={() => setNewItemForm((p) => ({ ...p, product_url: '' }))}
                      style={{ borderColor: 'var(--line)', color: 'var(--mute)' }}
                      className="px-2.5 border rounded-[8px] text-xs"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <textarea
                  rows={2}
                  value={newItemForm.specs}
                  onChange={(e) => setNewItemForm((p) => ({ ...p, specs: e.target.value }))}
                  placeholder="Specs..."
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                  className="w-full border rounded-[8px] px-3 py-1.5"
                />
                <button
                  type="submit"
                  disabled={adminSaving}
                  style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                  className="w-full min-h-[44px] py-2 rounded-[8px] font-medium uppercase tracking-wider"
                >
                  {adminSaving ? 'Saving...' : '+ Insert Record'}
                </button>
              </form>
            </div>

            <div
              style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
              className="lg:col-span-8 border rounded-[12px] p-5 space-y-3 text-xs"
            >
              <div
                style={{ borderColor: 'var(--line)' }}
                className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b"
              >
                <div className="flex items-center gap-2">
                  {adminSection === 'catalog' && (
                    <div
                      style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                      className="flex p-1 rounded-[8px] border"
                    >
                      <button
                        type="button"
                        onClick={() => setAdminTableSource('active')}
                        style={{
                          backgroundColor: adminTableSource === 'active' ? 'var(--ok-bg)' : 'transparent',
                          color: adminTableSource === 'active' ? 'var(--ok)' : 'var(--mute)',
                        }}
                        className="px-2.5 py-1 rounded-[6px] font-medium"
                      >
                        Active ({activeProducts.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setAdminTableSource('preorder')}
                        style={{
                          backgroundColor: adminTableSource === 'preorder' ? 'var(--panel)' : 'transparent',
                          color: adminTableSource === 'preorder' ? 'var(--ink)' : 'var(--mute)',
                        }}
                        className="px-2.5 py-1 rounded-[6px] font-medium"
                      >
                        Pre-Order ({preorderProducts.length})
                      </button>
                    </div>
                  )}
                  <select
                    value={adminCategoryFilter}
                    onChange={(e) => setAdminCategoryFilter(e.target.value)}
                    style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                    className="min-h-[38px] border rounded-[8px] px-2.5 py-1"
                  >
                    <option value="All">All Categories</option>
                    {CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
                <input
                  type="text"
                  placeholder="Filter records..."
                  value={adminSearch}
                  onChange={(e) => setAdminSearch(e.target.value)}
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                  className="min-h-[38px] border rounded-[8px] px-3 py-1"
                />
              </div>
              <div className="space-y-2 max-h-96 overflow-y-auto">
                {filteredAdminItems.map((item) => (
                  <div
                    key={item.id}
                    style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                    className="p-3 rounded-[8px] border flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <p style={{ color: 'var(--ink)' }} className="font-medium truncate">
                        {item.name}
                      </p>
                      <p style={{ color: 'var(--mute)' }} className="text-[11px]">
                        {item.category}
                        {item.product_url ? ' · Official URL linked' : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {adminSection === 'catalog' && (
                        <select
                          value={item.stock_status || 'In Stock'}
                          onChange={(e) =>
                            handleAdminQuickStatusToggle(item, currentAdminTableName, e.target.value)
                          }
                          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                          className="border rounded-[8px] px-2 py-1 text-[11px]"
                        >
                          <option value="In Stock">In Stock</option>
                          <option value="Pre-Order">Pre-Order</option>
                          <option value="Sold Out">Sold Out</option>
                        </select>
                      )}
                      <button
                        type="button"
                        onClick={() => setEditingItem({ ...item, _table: currentAdminTableName })}
                        style={{ borderColor: 'var(--line)', color: 'var(--link)' }}
                        className="px-2.5 py-1 rounded-[8px] border font-medium"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => handleAdminDeleteItem(item, currentAdminTableName)}
                        style={{ color: 'var(--mute)' }}
                        className="px-2 py-1 text-sm"
                      >
                        ×
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {adminSection === 'rules' && (
          <div
            style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
            className="border rounded-[12px] p-5 max-w-2xl space-y-4 text-xs"
          >
            <h3 style={{ color: 'var(--ink)' }} className="text-[18px] font-medium">
              DSS Rules & Shared Settings
            </h3>
            {settingsNotice && <p style={{ color: 'var(--warm)' }}>{settingsNotice}</p>}
            <form onSubmit={handleSaveDssRules} className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label style={{ color: 'var(--mute)' }} className="block mb-1">
                  PSU Headroom Buffer (W)
                </label>
                <input
                  type="number"
                  value={dssRules.psuBufferWatts}
                  onChange={(e) => setDssRules((r) => ({ ...r, psuBufferWatts: e.target.value }))}
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                  className="w-full min-h-[40px] border rounded-[8px] px-3 py-1.5 font-mono-tabular"
                />
              </div>
              <div>
                <label style={{ color: 'var(--mute)' }} className="block mb-1">
                  Min Recommended RAM (GB)
                </label>
                <input
                  type="number"
                  value={dssRules.minRecommendedRamGB}
                  onChange={(e) => setDssRules((r) => ({ ...r, minRecommendedRamGB: e.target.value }))}
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                  className="w-full min-h-[40px] border rounded-[8px] px-3 py-1.5 font-mono-tabular"
                />
              </div>
              <div>
                <label style={{ color: 'var(--mute)' }} className="block mb-1">
                  Min Storage Baseline (GB)
                </label>
                <input
                  type="number"
                  value={dssRules.minStorageCapacityGB}
                  onChange={(e) => setDssRules((r) => ({ ...r, minStorageCapacityGB: e.target.value }))}
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                  className="w-full min-h-[40px] border rounded-[8px] px-3 py-1.5 font-mono-tabular"
                />
              </div>
              <div>
                <label style={{ color: 'var(--mute)' }} className="block mb-1">
                  Max Tier Gap
                </label>
                <input
                  type="number"
                  value={dssRules.maxAllowedTierGap}
                  onChange={(e) => setDssRules((r) => ({ ...r, maxAllowedTierGap: e.target.value }))}
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                  className="w-full min-h-[40px] border rounded-[8px] px-3 py-1.5 font-mono-tabular"
                />
              </div>
              <div className="sm:col-span-2 flex gap-2 pt-2">
                <button
                  type="submit"
                  style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                  className="min-h-[44px] px-4 py-2 rounded-[8px] font-medium uppercase tracking-wider"
                >
                  Save Rules
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDssRules(DEFAULT_DSS_RULES);
                    localStorage.removeItem('bytebuild_dss_rules');
                  }}
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                  className="min-h-[44px] px-4 py-2 rounded-[8px] border font-medium"
                >
                  Reset Defaults
                </button>
              </div>
            </form>
          </div>
        )}

        {adminSection === 'quotations' && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 text-xs">
            <div
              style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
              className="border rounded-[12px] p-5 space-y-2.5"
            >
              <h3 style={{ color: 'var(--ink)' }} className="text-[16px] font-medium">
                Quotations ({adminQuotations.length})
              </h3>
              {adminQuotations.map((q) => (
                <div
                  key={q.id}
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                  className="p-3 rounded-[8px] border flex justify-between"
                >
                  <span style={{ color: 'var(--link)' }} className="font-mono-tabular">
                    {q.reference_code}
                  </span>
                  <span style={{ color: 'var(--ink)' }} className="font-mono-tabular">
                    {peso(q.total_price)}
                  </span>
                </div>
              ))}
            </div>
            <div
              style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
              className="border rounded-[12px] p-5 space-y-2.5"
            >
              <h3 style={{ color: 'var(--ink)' }} className="text-[16px] font-medium">
                Pre-Orders ({adminAllPreorders.length})
              </h3>
              {adminAllPreorders.map((ord) => (
                <div
                  key={ord.id}
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                  className="p-3 rounded-[8px] border flex justify-between items-center gap-2"
                >
                  <span style={{ color: 'var(--ink)' }}>{ord.product_name}</span>
                  <select
                    value={ord.status || 'Pending Supplier Confirmation'}
                    onChange={(e) => handleAdminUpdatePreorderStatus(ord.id, e.target.value)}
                    style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                    className="border rounded-[8px] px-2 py-1 text-[11px]"
                  >
                    <option value="Pending Supplier Confirmation">Pending Supplier</option>
                    <option value="Allocation Confirmed">Allocation Confirmed</option>
                    <option value="Ready for Pickup">Ready for Pickup</option>
                    <option value="Completed">Completed</option>
                  </select>
                </div>
              ))}
            </div>
          </div>
        )}

        {adminSection === 'ocrlab' && renderOcrLabPanel()}

        {editingItem && (
          <div
            style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
            className="fixed inset-0 z-[120] flex items-center justify-center p-4"
          >
            <div
              style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)', color: 'var(--ink)' }}
              className="border max-w-md w-full rounded-[14px] p-5 text-xs space-y-3 max-h-[88vh] overflow-y-auto"
            >
              <div className="flex justify-between items-center">
                <h4 className="text-[16px] font-medium">Edit Record</h4>
                <button
                  type="button"
                  onClick={() => setEditingItem(null)}
                  style={{ color: 'var(--mute)' }}
                  className="text-lg leading-none"
                >
                  ×
                </button>
              </div>
              <form onSubmit={handleAdminSaveEdit} className="space-y-3">
                <div>
                  <label style={{ color: 'var(--mute)' }} className="block mb-1">
                    Component Name
                  </label>
                  <input
                    type="text"
                    required
                    value={editingItem.name || ''}
                    onChange={(e) => setEditingItem((p) => ({ ...p, name: e.target.value }))}
                    style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                    className="w-full min-h-[40px] border rounded-[8px] px-3 py-1.5"
                  />
                </div>
                {editingItem._table !== REFERENCE_TABLE && (
                  <div>
                    <label style={{ color: 'var(--mute)' }} className="block mb-1">
                      Price (PHP)
                    </label>
                    <input
                      type="number"
                      value={editingItem.price || 0}
                      onChange={(e) => setEditingItem((p) => ({ ...p, price: e.target.value }))}
                      style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                      className="w-full min-h-[40px] border rounded-[8px] px-3 py-1.5 font-mono-tabular"
                    />
                  </div>
                )}
                <div>
                  <label style={{ color: 'var(--mute)' }} className="block mb-1">
                    Official Product URL (https:// only, optional)
                  </label>
                  <div className="flex gap-1.5">
                    <input
                      type="url"
                      maxLength={500}
                      value={editingItem.product_url || ''}
                      onChange={(e) => setEditingItem((p) => ({ ...p, product_url: e.target.value }))}
                      placeholder="https://..."
                      style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                      className="flex-1 min-h-[40px] border rounded-[8px] px-3 py-1.5"
                    />
                    {editingItem.product_url && (
                      <button
                        type="button"
                        onClick={() => setEditingItem((p) => ({ ...p, product_url: '' }))}
                        style={{ borderColor: 'var(--line)', color: 'var(--mute)' }}
                        className="px-2.5 border rounded-[8px]"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>
                <div>
                  <label style={{ color: 'var(--mute)' }} className="block mb-1">
                    Specs
                  </label>
                  <textarea
                    rows={2}
                    value={editingItem.specs || ''}
                    onChange={(e) => setEditingItem((p) => ({ ...p, specs: e.target.value }))}
                    style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                    className="w-full border rounded-[8px] px-3 py-1.5"
                  />
                </div>
                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setEditingItem(null)}
                    style={{ borderColor: 'var(--line)', color: 'var(--ink)' }}
                    className="flex-1 min-h-[40px] py-1.5 rounded-[8px] border"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={adminSaving}
                    style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                    className="flex-1 min-h-[40px] py-1.5 rounded-[8px] font-medium uppercase"
                  >
                    Update
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderLoginPage = () => {
    const authHeader = (
      <div
        style={{ borderColor: 'var(--line)' }}
        className="flex items-center gap-2.5 pb-4 mb-4 border-b"
      >
        <div
          style={{ backgroundColor: 'var(--panel)' }}
          className="rounded-[6px] p-1 inline-flex items-center justify-center shrink-0"
        >
          <img src={bbLogo} alt="ByteBuild Logo" className="h-[28px] w-auto object-contain" />
        </div>
        <div>
          <span
            style={{ color: 'var(--ink)' }}
            className="text-[15px] font-semibold tracking-[0.14em] uppercase block leading-none"
          >
            BYTEBUILD
          </span>
          <span style={{ color: 'var(--mute)' }} className="text-[11px] tracking-[0.08em] block mt-0.5">
            Account & Saved Builds
          </span>
        </div>
      </div>
    );

    if (currentUser && authMode !== 'update-password') {
      return (
        <div className="max-w-4xl mx-auto space-y-6 text-left">
          <div
            style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
            className="border rounded-[12px] p-5 flex flex-wrap justify-between items-center gap-3"
          >
            <div>
              <span
                style={{ color: 'var(--ok)' }}
                className="text-[11px] font-mono-tabular uppercase tracking-[0.18em] block"
              >
                AUTHENTICATED ACCOUNT
              </span>
              <h3 style={{ color: 'var(--ink)' }} className="text-[18px] font-medium mt-0.5">
                {currentUser.email}
              </h3>
            </div>
            <button
              onClick={handleSignOut}
              style={getStatusBadgeStyle('fail')}
              className="min-h-[44px] px-3.5 py-1.5 border rounded-[8px] text-xs font-medium"
            >
              Sign Out
            </button>
          </div>
          <div
            style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
            className="border rounded-[12px] p-5"
          >
            <h4
              style={{ color: 'var(--mute)' }}
              className="text-xs font-mono-tabular uppercase tracking-[0.18em] mb-3"
            >
              Saved Builds ({savedBuilds.length})
            </h4>
            {savedBuilds.length === 0 ? (
              <p style={{ color: 'var(--mute)' }} className="text-sm">
                No saved builds yet.
              </p>
            ) : (
              savedBuilds.map((b) => (
                <div
                  key={b.id}
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                  className="p-3.5 rounded-[8px] border flex justify-between items-center mb-2 gap-3"
                >
                  <div>
                    <p style={{ color: 'var(--ink)' }} className="text-sm font-medium">
                      {b.build_name}
                    </p>
                    <p style={{ color: 'var(--mute)' }} className="text-xs font-mono-tabular">
                      {peso(b.total_price)}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={() => handleLoadSavedBuild(b)}
                      style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                      className="min-h-[38px] px-3 py-1 rounded-[8px] text-xs font-medium"
                    >
                      Load
                    </button>
                    <button
                      onClick={() => handleDeleteSavedBuild(b.id)}
                      style={{ borderColor: 'var(--line)', color: 'var(--mute)' }}
                      className="min-h-[38px] px-2.5 py-1 border rounded-[8px] text-xs"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      );
    }

    if (authMode === 'update-password') {
      return (
        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
          className="max-w-md mx-auto border rounded-[12px] p-6 text-left"
        >
          {authHeader}
          <h3 style={{ color: 'var(--ink)' }} className="text-[18px] font-medium mb-3">
            Set New Password
          </h3>
          {authError && (
            <p style={{ color: 'var(--fail)' }} className="text-xs mb-2">
              {authError}
            </p>
          )}
          <form onSubmit={handleUpdatePassword} className="space-y-3">
            <div className="relative">
              <input
                type={showPassword ? 'text' : 'password'}
                required
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Enter new password"
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                className="w-full min-h-[44px] border rounded-[8px] px-3 py-2 pr-14 text-xs"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                style={{ color: 'var(--mute)' }}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-xs"
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
            <button
              type="submit"
              disabled={authLoading}
              style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
              className="w-full min-h-[44px] py-2 rounded-[8px] text-xs font-medium uppercase tracking-wider"
            >
              Update Password
            </button>
          </form>
        </div>
      );
    }

    if (authMode === 'forgot-password') {
      return (
        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
          className="max-w-md mx-auto border rounded-[12px] p-6 text-left"
        >
          {authHeader}
          <h3 style={{ color: 'var(--ink)' }} className="text-[18px] font-medium mb-3">
            Reset Password
          </h3>
          {forgotEmailSent ? (
            <p style={{ color: 'var(--ok)' }} className="text-xs">
              Recovery email sent. Check your inbox to continue.
            </p>
          ) : (
            <form onSubmit={handlePasswordReset} className="space-y-3">
              <input
                type="email"
                required
                value={authEmail}
                onChange={(e) => setAuthEmail(e.target.value)}
                placeholder="Email"
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                className="w-full min-h-[44px] border rounded-[8px] px-3 py-2 text-xs"
              />
              <button
                type="submit"
                disabled={authLoading}
                style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                className="w-full min-h-[44px] py-2 rounded-[8px] text-xs font-medium uppercase tracking-wider"
              >
                Send Recovery Email
              </button>
            </form>
          )}
          <button
            type="button"
            onClick={() => setAuthMode('login')}
            style={{ color: 'var(--link)' }}
            className="mt-3 text-xs underline"
          >
            Back to Sign In
          </button>
        </div>
      );
    }

    return (
      <div
        style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)' }}
        className="max-w-md mx-auto border rounded-[12px] p-6 text-left"
      >
        {authHeader}
        <h3 style={{ color: 'var(--ink)' }} className="text-[18px] font-medium mb-3">
          {authMode === 'login' ? 'Sign In' : 'Create Account'}
        </h3>
        {authError && (
          <p style={{ color: 'var(--fail)' }} className="text-xs mb-2">
            {authError}
          </p>
        )}
        <form onSubmit={handleAuthSubmit} className="space-y-3">
          <input
            type="email"
            required
            value={authEmail}
            onChange={(e) => setAuthEmail(e.target.value)}
            placeholder="Email"
            style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
            className="w-full min-h-[44px] border rounded-[8px] px-3 py-2 text-xs"
          />
          <div className="relative">
            <input
              type={showPassword ? 'text' : 'password'}
              required
              value={authPassword}
              onChange={(e) => setAuthPassword(e.target.value)}
              placeholder="Password"
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
              className="w-full min-h-[44px] border rounded-[8px] px-3 py-2 pr-14 text-xs"
            />
            <button
              type="button"
              onClick={() => setShowPassword((prev) => !prev)}
              style={{ color: 'var(--mute)' }}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-xs"
            >
              {showPassword ? 'Hide' : 'Show'}
            </button>
          </div>
          <button
            type="submit"
            disabled={authLoading}
            style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
            className="w-full min-h-[44px] py-2 rounded-[8px] text-xs font-medium uppercase tracking-wider"
          >
            {authLoading ? 'Verifying...' : authMode === 'login' ? 'Sign In' : 'Create Account'}
          </button>
        </form>
        <div className="mt-4 flex justify-between text-xs">
          <button
            type="button"
            onClick={() => {
              setShowPassword(false);
              setAuthMode(authMode === 'login' ? 'register' : 'login');
            }}
            style={{ color: 'var(--link)' }}
            className="hover:underline"
          >
            {authMode === 'login' ? 'Need an account? Register' : 'Have an account? Sign In'}
          </button>
          {authMode === 'login' && (
            <button
              type="button"
              onClick={() => {
                setShowPassword(false);
                setAuthMode('forgot-password');
              }}
              style={{ color: 'var(--mute)' }}
              className="hover:opacity-80"
            >
              Forgot password?
            </button>
          )}
        </div>
      </div>
    );
  };

  const renderProductModal = () => {
    if (!selectedProduct) return null;
    const product = selectedProduct;
    const psu = getPsuProfile(product);
    const ramInfo = getRamSummary(product, selectedRamCount);
    const learnUrl = getPartLearnMoreHref(product);
    const imagesUrl = getPartImagesHref(product);

    return (
      <div
        style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
        className="fixed inset-0 z-[100] flex items-center justify-center p-4"
      >
        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)', color: 'var(--ink)' }}
          className="border max-w-xl w-full rounded-[14px] flex flex-col max-h-[85vh] text-left"
        >
          <div
            style={{ borderColor: 'var(--line)' }}
            className="flex justify-between items-start gap-3 p-5 border-b shrink-0"
          >
            <div className="flex items-center gap-3 min-w-0">
              <div
                style={{ backgroundColor: 'var(--icon-bg)', borderColor: 'var(--icon-dash)' }}
                className="w-12 h-12 rounded-[8px] border border-dashed flex items-center justify-center shrink-0"
              >
                <CategoryLineIcon category={product.category} className="w-6 h-6" />
              </div>
              <div className="min-w-0">
                <span
                  style={{ color: 'var(--link)' }}
                  className="text-[11px] font-mono-tabular uppercase tracking-[0.18em] block"
                >
                  {getCategoryLabel(product.category)} · {product.brand || 'OEM'}
                </span>
                <h3 className="text-[18px] font-medium leading-snug mt-0.5 truncate">{product.name}</h3>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSelectedProduct(null)}
              style={{ borderColor: 'var(--line)', color: 'var(--mute)' }}
              className="min-w-[44px] min-h-[44px] rounded-[8px] border flex items-center justify-center text-lg leading-none shrink-0"
              aria-label="Close specs modal"
            >
              ×
            </button>
          </div>

          <div className="p-5 overflow-y-auto space-y-4 text-sm">
            <p style={{ color: 'var(--mute)' }} className="leading-relaxed">
              {product.specs ||
                (normalizeText(product.category) === 'memory'
                  ? `${ramInfo.stickCount}x ${ramInfo.perStickCapacity || ''}GB`
                  : `SPL Tier ${psu.tier} · Hardware Score ${product.hardware_score || 75}/100`)}
            </p>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-xs">
              <div
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                className="p-3 rounded-[8px] border"
              >
                <span style={{ color: 'var(--mute)' }} className="block text-[11px]">
                  SKU
                </span>
                <span className="font-mono-tabular font-medium">{product.sku_code || product.id}</span>
              </div>
              <div
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                className="p-3 rounded-[8px] border"
              >
                <span style={{ color: 'var(--mute)' }} className="block text-[11px]">
                  Retail Price
                </span>
                <span className="font-mono-tabular font-medium">
                  {product.price ? peso(product.price) : 'Reference'}
                </span>
              </div>
              <div
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                className="p-3 rounded-[8px] border"
              >
                <span style={{ color: 'var(--mute)' }} className="block text-[11px]">
                  Availability
                </span>
                <span className="font-mono-tabular font-medium">{product.stock_status || 'In Stock'}</span>
              </div>
              {product.socket && (
                <div
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                  className="p-3 rounded-[8px] border"
                >
                  <span style={{ color: 'var(--mute)' }} className="block text-[11px]">
                    Socket
                  </span>
                  <span className="font-mono-tabular font-medium">{product.socket}</span>
                </div>
              )}
              {product.memory_type && (
                <div
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                  className="p-3 rounded-[8px] border"
                >
                  <span style={{ color: 'var(--mute)' }} className="block text-[11px]">
                    Memory Type
                  </span>
                  <span className="font-mono-tabular font-medium">{product.memory_type}</span>
                </div>
              )}
              {product.form_factor && (
                <div
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                  className="p-3 rounded-[8px] border"
                >
                  <span style={{ color: 'var(--mute)' }} className="block text-[11px]">
                    Form Factor
                  </span>
                  <span className="font-mono-tabular font-medium">{product.form_factor}</span>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <a
                href={learnUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{ borderColor: 'var(--line)', color: 'var(--link)', backgroundColor: 'var(--bg)' }}
                className="min-h-[44px] px-3.5 py-2 rounded-[8px] border text-xs font-medium inline-flex items-center"
              >
                Learn more →
              </a>
              <a
                href={imagesUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{ borderColor: 'var(--line)', color: 'var(--mute)', backgroundColor: 'var(--bg)' }}
                className="min-h-[44px] px-3.5 py-2 rounded-[8px] border text-xs font-medium inline-flex items-center"
              >
                Images →
              </a>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderQuotationModal = () => {
    if (!quotationModalOpen) return null;
    const exportBuild = activePage === 'upgrade' ? effectiveParts : selectedBuild;
    const rows = CATEGORIES.map((cat) => {
      const item = exportBuild[cat];
      if (!item) return null;
      const isOwned = activePage === 'upgrade' && !selectedBuild[cat] && Boolean(existingPc[cat]);
      const price = isOwned ? 0 : getEffectiveItemPrice(cat, item, activeRamCount || 2);
      return {
        category: getCategoryLabel(cat),
        name: item.name,
        isOwned,
        price,
      };
    }).filter(Boolean);

    return (
      <div
        style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
        className="fixed inset-0 z-[125] flex items-center justify-center p-4"
      >
        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)', color: 'var(--ink)' }}
          className="border max-w-2xl w-full rounded-[14px] flex flex-col max-h-[88vh] text-left"
        >
          <div
            style={{ borderColor: 'var(--line)' }}
            className="flex items-center justify-between gap-3 p-5 border-b shrink-0"
          >
            <div className="flex items-center gap-2.5">
              <div
                style={{ backgroundColor: 'var(--panel)' }}
                className="rounded-[6px] p-1 inline-flex items-center justify-center shrink-0"
              >
                <img src={bbLogo} alt="ByteBuild Logo" className="h-[28px] w-auto object-contain" />
              </div>
              <div>
                <span
                  style={{ color: 'var(--ink)' }}
                  className="text-[14px] font-semibold tracking-[0.14em] uppercase block leading-none"
                >
                  BYTEBUILD QUOTATION
                </span>
                <span style={{ color: 'var(--mute)' }} className="text-xs font-mono-tabular block mt-0.5">
                  Ref: BB-{printReferenceId} · {printDateString}
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setQuotationModalOpen(false)}
              style={{ borderColor: 'var(--line)', color: 'var(--mute)' }}
              className="min-w-[44px] min-h-[44px] rounded-[8px] border flex items-center justify-center text-lg leading-none"
              aria-label="Close quotation modal"
            >
              ×
            </button>
          </div>

          <div className="p-5 overflow-y-auto space-y-4 text-xs">
            <div className="space-y-1.5">
              {rows.map((r) => (
                <div
                  key={r.category}
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
                  className="p-2.5 rounded-[8px] border flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <span style={{ color: 'var(--mute)' }} className="text-[11px] font-mono-tabular uppercase block">
                      {r.category}
                    </span>
                    <span className="font-medium truncate block">{r.name}</span>
                  </div>
                  <span className="font-mono-tabular shrink-0">
                    {r.isOwned ? 'Owned' : peso(r.price)}
                  </span>
                </div>
              ))}
            </div>

            <div
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)' }}
              className="p-3 rounded-[8px] border flex justify-between items-center"
            >
              <span style={{ color: 'var(--mute)' }}>Estimated Total (PHP)</span>
              <span className="text-[18px] font-medium font-mono-tabular">{peso(totalPrice)}</span>
            </div>

            <label style={{ color: 'var(--mute)' }} className="flex items-start gap-2 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={quoteConsentChecked}
                onChange={(e) => setQuoteConsentChecked(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                I agree to the{' '}
                <button
                  type="button"
                  onClick={() => setPrivacyModalOpen(true)}
                  style={{ color: 'var(--link)' }}
                  className="underline"
                >
                  Data Privacy Notice (RA 10173)
                </button>{' '}
                for quotation export.
              </span>
            </label>

            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => window.print()}
                style={{ borderColor: 'var(--line)', color: 'var(--ink)' }}
                className="min-h-[44px] px-4 py-2 rounded-[8px] border font-medium"
              >
                Print A4
              </button>
              <button
                type="button"
                onClick={handleExportQuotation}
                disabled={exportingQuote}
                style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                className="min-h-[44px] px-4 py-2 rounded-[8px] font-medium uppercase tracking-wider disabled:opacity-40"
              >
                {exportingQuote ? 'Exporting...' : 'Download HTML Quote'}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderCustomPartModal = () => {
    if (!customModalOpen) return null;
    return (
      <div
        style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
        className="fixed inset-0 z-[115] flex items-center justify-center p-4"
      >
        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)', color: 'var(--ink)' }}
          className="border max-w-md w-full rounded-[14px] flex flex-col max-h-[85vh] text-left"
        >
          <div
            style={{ borderColor: 'var(--line)' }}
            className="flex justify-between items-center p-5 border-b shrink-0"
          >
            <h3 className="text-[16px] font-medium">Add Custom Current Part</h3>
            <button
              type="button"
              onClick={() => setCustomModalOpen(false)}
              style={{ borderColor: 'var(--line)', color: 'var(--mute)' }}
              className="min-w-[44px] min-h-[44px] rounded-[8px] border flex items-center justify-center text-lg leading-none"
            >
              ×
            </button>
          </div>
          <form onSubmit={handleAddCustomPart} className="p-5 overflow-y-auto space-y-3 text-xs">
            <select
              value={customPartForm.category}
              onChange={(e) => setCustomPartForm((p) => ({ ...p, category: e.target.value }))}
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
              className="w-full min-h-[44px] border rounded-[8px] px-3 py-2"
            >
              {CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {getCategoryLabel(cat)}
                </option>
              ))}
            </select>
            <input
              type="text"
              required
              value={customPartForm.name}
              onChange={(e) => setCustomPartForm((p) => ({ ...p, name: e.target.value }))}
              placeholder="Part name *"
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
              className="w-full min-h-[44px] border rounded-[8px] px-3 py-2"
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                value={customPartForm.socket}
                onChange={(e) => setCustomPartForm((p) => ({ ...p, socket: e.target.value }))}
                placeholder="Socket (AM4/AM5/LGA1700)"
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                className="w-full min-h-[44px] border rounded-[8px] px-3 py-2"
              />
              <input
                type="number"
                value={customPartForm.wattage}
                onChange={(e) => setCustomPartForm((p) => ({ ...p, wattage: e.target.value }))}
                placeholder="Wattage (W)"
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
                className="w-full min-h-[44px] border rounded-[8px] px-3 py-2 font-mono-tabular"
              />
            </div>
            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => setCustomModalOpen(false)}
                style={{ borderColor: 'var(--line)', color: 'var(--ink)' }}
                className="flex-1 min-h-[44px] py-2 rounded-[8px] border"
              >
                Cancel
              </button>
              <button
                type="submit"
                style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                className="flex-1 min-h-[44px] py-2 rounded-[8px] font-medium uppercase"
              >
                Save Part
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  };

  const renderPreorderModal = () => {
    if (!preorderModalItem) return null;
    return (
      <div
        style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
        className="fixed inset-0 z-[110] flex items-center justify-center p-4"
      >
        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)', color: 'var(--ink)' }}
          className="border max-w-md w-full rounded-[14px] flex flex-col max-h-[85vh] text-left"
        >
          <div
            style={{ borderColor: 'var(--line)' }}
            className="flex justify-between items-center p-5 border-b shrink-0"
          >
            <h3 className="text-[16px] font-medium truncate pr-2">Pre-Order: {preorderModalItem.name}</h3>
            <button
              type="button"
              onClick={() => setPreorderModalItem(null)}
              style={{ borderColor: 'var(--line)', color: 'var(--mute)' }}
              className="min-w-[44px] min-h-[44px] rounded-[8px] border flex items-center justify-center text-lg leading-none shrink-0"
            >
              ×
            </button>
          </div>
          <form onSubmit={handlePreorderSubmit} className="p-5 overflow-y-auto space-y-3 text-xs">
            <input
              type="text"
              required
              value={preorderForm.customer_name}
              onChange={(e) => setPreorderForm((p) => ({ ...p, customer_name: e.target.value }))}
              placeholder="Full Name"
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
              className="w-full min-h-[44px] border rounded-[8px] px-3 py-2"
            />
            <input
              type="tel"
              required
              value={preorderForm.contact_number}
              onChange={(e) => setPreorderForm((p) => ({ ...p, contact_number: e.target.value }))}
              placeholder="Contact Number"
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--line)', color: 'var(--ink)' }}
              className="w-full min-h-[44px] border rounded-[8px] px-3 py-2"
            />
            <label style={{ color: 'var(--mute)' }} className="flex items-start gap-2 text-xs">
              <input
                type="checkbox"
                checked={preorderForm.consent}
                onChange={(e) => setPreorderForm((p) => ({ ...p, consent: e.target.checked }))}
                className="mt-0.5"
              />
              <span>I agree to the Data Privacy Notice (RA 10173) for pre-order processing.</span>
            </label>
            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => setPreorderModalItem(null)}
                style={{ borderColor: 'var(--line)', color: 'var(--ink)' }}
                className="flex-1 min-h-[44px] py-2 rounded-[8px] border"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={preorderSubmitting}
                style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                className="flex-1 min-h-[44px] py-2 rounded-[8px] font-medium uppercase"
              >
                {preorderSubmitting ? 'Logging...' : 'Confirm'}
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  };

  const renderPrivacyModal = () => {
    if (!privacyModalOpen) return null;
    return (
      <div
        style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
        className="fixed inset-0 z-[130] flex items-center justify-center p-4"
      >
        <div
          style={{ backgroundColor: 'var(--panel)', borderColor: 'var(--line)', color: 'var(--ink)' }}
          className="border max-w-lg w-full rounded-[14px] flex flex-col max-h-[85vh] text-left"
        >
          <div
            style={{ borderColor: 'var(--line)' }}
            className="flex justify-between items-center p-5 border-b shrink-0"
          >
            <h3 className="text-[16px] font-medium">Data Privacy Notice (RA 10173)</h3>
            <button
              type="button"
              onClick={() => setPrivacyModalOpen(false)}
              style={{ borderColor: 'var(--line)', color: 'var(--mute)' }}
              className="min-w-[44px] min-h-[44px] rounded-[8px] border flex items-center justify-center text-lg leading-none"
              aria-label="Close privacy notice"
            >
              ×
            </button>
          </div>
          <div className="p-5 overflow-y-auto">
            <p style={{ color: 'var(--mute)' }} className="text-sm leading-relaxed">
              {PRIVACY_NOTICE_TEXT}
            </p>
          </div>
        </div>
      </div>
    );
  };

  if (loading) {
    return (
      <>
        <ByteBuildGlobalStyles themeMode={themeMode} />
        <div
          style={{ backgroundColor: 'var(--bg)', color: 'var(--mute)' }}
          className="min-h-screen flex items-center justify-center"
        >
          <p className="text-xs font-mono-tabular">Loading ByteBuild Hardware Inventory...</p>
        </div>
      </>
    );
  }

  const navItems = ['home', 'products', 'builder', 'upgrade', ...(canAccessAdmin ? ['admin'] : [])];

  return (
    <>
      <ByteBuildGlobalStyles themeMode={themeMode} />
      <div className="bb-grid-backdrop" aria-hidden="true" />
      <div
        style={{ color: 'var(--ink)' }}
        className="min-h-screen flex flex-col relative z-10"
      >
        <header
          style={{
            backgroundColor: 'var(--panel-header)',
            borderColor: 'var(--line)',
          }}
          className="border-b sticky top-0 z-50 bb-safe-top"
        >
          <div className="bb-shell h-[68px] flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={handleLogoClick}
              className="flex items-center gap-[12px] text-left shrink-0 min-h-[44px]"
            >
              <div
                style={{ backgroundColor: 'var(--panel)' }}
                className="rounded-[6px] p-0.5 inline-flex items-center justify-center shrink-0"
              >
                <img
                  src={bbLogo}
                  alt="ByteBuild Logo"
                  className="h-[36px] w-auto shrink-0 object-contain"
                />
              </div>
              <div>
                <span
                  style={{ color: 'var(--ink)' }}
                  className="text-[19px] font-semibold tracking-[0.14em] uppercase block leading-none"
                >
                  BYTEBUILD
                </span>
                <span
                  style={{ color: 'var(--mute)' }}
                  className="hidden sm:block text-[12px] tracking-[0.08em] mt-1 leading-none"
                >
                  Guided PC Builder
                </span>
              </div>
            </button>

            <nav className="hidden md:flex items-center gap-6">
              {navItems.map((page) => {
                const isCurrent = activePage === page;
                const label =
                  page === 'products' ? 'Inventory' : page === 'admin' ? 'Admin' : page;
                return (
                  <button
                    key={page}
                    type="button"
                    onClick={() => setActivePage(page)}
                    style={{
                      color: isCurrent ? 'var(--ink)' : 'var(--mute)',
                      borderBottomColor: isCurrent ? 'var(--link)' : 'transparent',
                    }}
                    className="min-h-[44px] py-1 border-b text-[13px] font-medium uppercase tracking-[0.1em] hover:opacity-90"
                  >
                    {label}
                  </button>
                );
              })}
            </nav>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setThemeMode((prev) => (prev === 'night' ? 'day' : 'night'))}
                aria-label={themeMode === 'night' ? 'Switch to day mode' : 'Switch to night mode'}
                title={themeMode === 'night' ? 'Day mode' : 'Night mode'}
                style={{
                  backgroundColor: 'var(--panel)',
                  borderColor: 'var(--line)',
                  color: 'var(--ink)',
                }}
                className="min-w-[44px] min-h-[44px] sm:min-w-[38px] sm:min-h-[38px] px-2.5 rounded-[8px] border inline-flex items-center justify-center hover:opacity-85"
              >
                {themeMode === 'night' ? (
                  <svg
                    className="w-4 h-4"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <circle cx="12" cy="12" r="4" />
                    <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
                  </svg>
                ) : (
                  <svg
                    className="w-4 h-4"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
                  </svg>
                )}
              </button>

              <button
                type="button"
                onClick={() => setActivePage('login')}
                style={{
                  backgroundColor: 'var(--panel)',
                  borderColor: 'var(--line)',
                  color: 'var(--ink)',
                }}
                className="min-h-[44px] sm:min-h-[38px] px-3.5 py-1.5 rounded-[8px] border text-xs font-medium hover:opacity-85"
              >
                {currentUser ? currentUser.email.split('@')[0] : 'Sign In'}
              </button>
            </div>
          </div>

          <div
            style={{ borderColor: 'var(--line)', backgroundColor: 'var(--panel)' }}
            className="md:hidden border-t overflow-x-auto no-scrollbar"
          >
            <div className="bb-shell flex items-center gap-4">
              {navItems.map((page) => {
                const isCurrent = activePage === page;
                const label =
                  page === 'products' ? 'Inventory' : page === 'admin' ? 'Admin' : page;
                return (
                  <button
                    key={`m-${page}`}
                    type="button"
                    onClick={() => setActivePage(page)}
                    style={{
                      color: isCurrent ? 'var(--ink)' : 'var(--mute)',
                      borderBottomColor: isCurrent ? 'var(--link)' : 'transparent',
                    }}
                    className="shrink-0 min-h-[44px] border-b text-[12px] font-medium uppercase tracking-[0.1em]"
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        </header>

        {bannerNotice && (
          <div className="bb-shell pt-4 print:hidden">
            <div
              style={{
                backgroundColor: 'var(--panel)',
                borderColor:
                  bannerNotice.type === 'error'
                    ? 'var(--fail)'
                    : bannerNotice.type === 'success'
                    ? 'var(--ok)'
                    : 'var(--warm)',
                color: 'var(--ink)',
              }}
              className="p-3.5 rounded-[12px] border text-xs flex items-center justify-between gap-3"
            >
              <span>
                {bannerNotice.message} {offlineMode ? '(Offline / using cached data)' : ''}
              </span>
              <div className="flex items-center gap-2 shrink-0">
                {typeof bannerNotice.onRetry === 'function' && (
                  <button
                    type="button"
                    onClick={bannerNotice.onRetry}
                    style={{ backgroundColor: 'var(--accent)', color: '#ffffff' }}
                    className="min-h-[36px] px-3 py-1 rounded-[8px] font-medium"
                  >
                    Retry
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setBannerNotice(null)}
                  style={{ color: 'var(--mute)' }}
                  className="min-w-[36px] min-h-[36px] text-base"
                >
                  ×
                </button>
              </div>
            </div>
          </div>
        )}

        <main key={activePage} className="bb-window-enter flex-1 bb-shell py-6 sm:py-8 pb-24 lg:pb-10">
          {activePage === 'home' && renderHomePage()}
          {activePage === 'products' && renderInventoryPage()}
          {activePage === 'builder' && renderBuilderPage()}
          {activePage === 'upgrade' && renderUpgradePage()}
          {activePage === 'admin' && renderAdminPage()}
          {activePage === 'login' && renderLoginPage()}
        </main>

        <footer
          style={{ borderColor: 'var(--line)', backgroundColor: 'var(--panel)', color: 'var(--mute)' }}
          className="border-t py-4 text-[12px] print:hidden bb-safe-bottom"
        >
          <div className="bb-shell flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
            <span>
              Prices and stock are estimates; the shop confirms the final quotation. Product details and images belong to their respective owners.
            </span>
            <button
              type="button"
              onClick={() => setPrivacyModalOpen(true)}
              style={{ color: 'var(--link)' }}
              className="underline shrink-0"
            >
              Privacy Notice (RA 10173)
            </button>
          </div>
        </footer>
      </div>

      {renderFloatingMobileBar()}
      {renderMobileManifestDrawer()}
      {renderCustomPartModal()}
      {renderProductModal()}
      {renderPreorderModal()}
      {renderQuotationModal()}
      {renderPrivacyModal()}
    </>
  );
}
