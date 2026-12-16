import { payloadHash } from '../../core/canonicalJson.js';

type FormulaFamily = 'TECHNICAL' | 'CHART' | 'MICROSTRUCTURE' | 'FUTURES' | 'MEMECOIN' | 'DECISION_EVALUATION';
type FormulaImplementation = 'REUSE' | 'EXTEND' | 'NEW_IN_OWNER' | 'INPUT_BLOCKED';
type OwnerPath = `server/src/${string}.ts`;

type FormulaSpec = Readonly<{
  formulaId: `F${number}`;
  formulaVersion: string;
  name: string;
  family: FormulaFamily;
  implementationStatus: FormulaImplementation;
  skillIds: readonly `S${number}`[];
  unit: string;
  prerequisiteFormulaIds: readonly `F${number}`[];
  ownerPaths: readonly OwnerPath[];
  proposedOwnerPaths?: readonly OwnerPath[];
  equationLatex: string;
  requiredInputs: readonly string[];
  implementationSemantics: string;
  guards: readonly string[];
}>;

// Static responsibility map. Observation readiness and strategy qualification belong to the existing owners.
// Bump the formula's version when its calculation, inputs, units or guards change.
const SPECS: readonly FormulaSpec[] = [
  {
    formulaId: 'F01', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'EXTEND',
    name: 'Log return',
    unit: 'dimensionless per bar',
    skillIds: ['S05'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/features/indicators.ts'],
    equationLatex: 'r_t=\\ln(C_t/C_{t-1})',
    requiredInputs: ['Two consecutive closed positive closes'],
    implementationSemantics:
      'Already computed internally for realizedVol20. Expose the canonical result; do not relabel ' +
      'ret1/ret5/ret20, which are simple fractional returns.',
    guards: [
      'Nonpositive price or a missing interval is invalid; no log of zero.',
      'Unadjusted interval/venue changes are not one return series.',
    ],
  },
  {
    formulaId: 'F02', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'REUSE',
    name: 'Exponential moving average',
    unit: 'quote per base',
    skillIds: ['S02', 'S05'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/features/indicators.ts'],
    equationLatex: 'E_t=\\alpha C_t+(1-\\alpha)E_{t-1},\\quad\\alpha=2/(n+1)',
    requiredInputs: ['Closed contiguous closes', 'Period n and original SMA seed'],
    implementationSemantics:
      'Reuse ema9/20/50/200 and internal 12/26/signal paths. Canonical initialization is the first ' +
      'n-close SMA, not first-price initialization. Parameter hash distinguishes periods.',
    guards: [
      'Warmup is not zero.',
      'Displayed truncated prefix cannot recreate the original accumulated EMA.',
    ],
  },
  {
    formulaId: 'F03', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'REUSE',
    name: 'True range and Wilder ATR',
    unit: 'quote per base',
    skillIds: ['S05', 'S29'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/features/indicators.ts'],
    equationLatex: 'TR_t=\\max(H_t-L_t,\\lvert H_t-C_{t-1}\\rvert,\\lvert L_t-C_{t-1}\\rvert),\\quad ATR_t=((n-1)ATR_{t-1}+TR_t)/n',
    requiredInputs: ['High/low and previous close', 'n true ranges for initial SMA'],
    implementationSemantics:
      'Reuse ATR14/Wilder state. Initial true ranges need the preceding candle. Chart prior-ATR ' +
      'normalization must exclude the signal candle.',
    guards: [
      'Seed from n valid true ranges; reject malformed OHLC or gaps.',
      'ATR=0 cannot be a positive sizing denominator.',
    ],
  },
  {
    formulaId: 'F04', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'REUSE',
    name: 'Normalized ATR',
    unit: 'fraction',
    skillIds: ['S05'],
    prerequisiteFormulaIds: ['F03'],
    ownerPaths: ['server/src/features/indicators.ts'],
    equationLatex: 'a_t=ATR_t/C_t',
    requiredInputs: ['F03', 'Positive close'],
    implementationSemantics:
      'Canonical atrPct is a fraction. Multiply by 100 once only for percent display.',
    guards: [
      'C<=0 invalid; missing ATR remains missing.',
      'Do not compare fractions to thresholds written in percent.',
    ],
  },
  {
    formulaId: 'F05', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'REUSE',
    name: 'Per-bar realized volatility',
    unit: 'fraction per bar',
    skillIds: ['S05', 'S18'],
    prerequisiteFormulaIds: ['F01'],
    ownerPaths: ['server/src/features/indicators.ts'],
    equationLatex: '\\sigma_r=\\sqrt{N^{-1}\\sum_{i=1}^{N}(r_i-\\bar r)^2}',
    requiredInputs: ['F01 over closed contiguous bars'],
    implementationSemantics:
      'Current realizedVol20 uses population SD of up to 20 log returns, with at least two returns. ' +
      'Full-window research readiness can require 20 returns; record actual count. This is not ' +
      'annualized volatility or uncentered sqrt(sum r²).',
    guards: [
      'Sample/population conventions and time interval are definition identity.',
      'Partial-history values are not silently called full-20.',
    ],
  },
  {
    formulaId: 'F06', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'REUSE',
    name: 'Bollinger bandwidth',
    unit: 'fraction',
    skillIds: ['S03', 'S05'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/features/indicators.ts'],
    equationLatex: 'U=\\mu_C+2\\sigma_C,\\quad L=\\mu_C-2\\sigma_C,\\quad BW=(U-L)/\\mu_C',
    requiredInputs: ['20 closed closes', 'Population SD'],
    implementationSemantics:
      'Reuse bbUpper/bbLower/bbMid/bbWidth. Current-inclusive mean/variance; bbWidth requires full20. ' +
      'Reuse existing bandwidth-percentile state when needed.',
    guards: [
      'Positive mean required.',
      'Flat bands have width zero; this does not manufacture a direction.',
    ],
  },
  {
    formulaId: 'F07', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'REUSE',
    name: 'Price z-score',
    unit: 'standard deviations',
    skillIds: ['S05', 'S16'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/features/indicators.ts'],
    equationLatex: 'z_t=(C_t-\\mu_C)/\\sigma_C',
    requiredInputs: ['Current-inclusive close window', 'Population SD'],
    implementationSemantics:
      'Reuse zscore20 and record actual current window. Full20 readiness is a profile decision. This is ' +
      'descriptive standardized distance, not a tail probability.',
    guards: [
      'Zero SD is degenerate/unavailable, not a fabricated extreme or neutral score.',
      'Normality is not implied.',
    ],
  },
  {
    formulaId: 'F08', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'REUSE',
    name: 'Wilder RSI',
    unit: '0 to 100 index',
    skillIds: ['S02', 'S05'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/features/indicators.ts'],
    equationLatex: 'G=W_n(\\max(\\Delta C,0)),\\quad D=W_n(\\max(-\\Delta C,0)),\\quad RSI=100-\\frac{100}{1+G/D}',
    requiredInputs: ['14 close changes', 'Canonical Wilder seed'],
    implementationSemantics:
      'Reuse rsi14. Canonical flat G=D=0 gives50; positive gains with zero losses gives100. RSI is ' +
      'momentum context, not an automatic sell above70.',
    guards: ['Honor explicit flat/one-sided edge conventions.', 'Do not average RSI with probability.'],
  },
  {
    formulaId: 'F09', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'REUSE',
    name: 'MACD histogram',
    unit: 'quote per base',
    skillIds: ['S02', 'S05'],
    prerequisiteFormulaIds: ['F02'],
    ownerPaths: ['server/src/features/indicators.ts'],
    equationLatex: 'M_t=EMA_{12}(C)_t-EMA_{26}(C)_t,\\quad Hist_t=M_t-EMA_9(M)_t',
    requiredInputs: ['F02 with periods12/26 and signal9'],
    implementationSemantics:
      'Reuse macd/macdSignal/macdHist. Signal EMA is seeded from available MACD values; uninterrupted ' +
      'histogram warmup is34 bars.',
    guards: [
      'EMA/MACD share price lineage; they are not independent confirmations.',
      'Do not replace unavailable signal with zero.',
    ],
  },
  {
    formulaId: 'F10', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'REUSE',
    name: 'Directional movement and ADX',
    unit: '0 to 100 index',
    skillIds: ['S05'],
    prerequisiteFormulaIds: ['F03'],
    ownerPaths: ['server/src/features/indicators.ts'],
    equationLatex: 'DI^\\pm=100\\,W_n(DM^\\pm)/ATR,\\quad DX=100\\frac{\\lvert DI^+-DI^-\\rvert}{DI^++DI^-},\\quad ADX=W_n(DX)',
    requiredInputs: ['Closed high/low changes', 'F03', 'Wilder state'],
    implementationSemantics:
      'Positive high change wins +DM only when positive and greater than the downward low change; -DM ' +
      'mirrors it. Reuse plusDI/minusDI/adx14. ADX is strength, not long/short direction.',
    guards: [
      'Zero ATR leaves DI unavailable; finite DI sum zero uses canonical DX=0.',
      'Seed and warmup must match the current engine.',
    ],
  },
  {
    formulaId: 'F11', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'REUSE',
    name: 'Kaufman efficiency ratio',
    unit: '0 to 1 ratio',
    skillIds: ['S05'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/features/indicators.ts'],
    equationLatex: 'ER=\\frac{\\lvert C_t-C_{t-n}\\rvert}{\\sum_{j=t-n+1}^{t}\\lvert C_j-C_{j-1}\\rvert}',
    requiredInputs: ['Closed price path'],
    implementationSemantics:
      'Reuse efficiencyRatio10; current implementation may use a shorter available path, so record the ' +
      'actual lookback and require full10 if the profile says so.',
    guards: ['All-zero path is undefined in the canonical engine, not proof of efficient movement.'],
  },
  {
    formulaId: 'F12', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'REUSE',
    name: 'Rolling bar VWAP approximation',
    unit: 'quote per base',
    skillIds: ['S02', 'S51'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/features/indicators.ts', 'server/src/market/tradeBars.ts'],
    equationLatex: '\\widetilde{VWAP}=\\frac{\\sum_i [(H_i+L_i+C_i)/3]V_i}{\\sum_i V_i}',
    requiredInputs: ['Closed bars and base volumes'],
    implementationSemantics:
      'Reuse vwap20. This HLC3-weighted bar approximation is not true trade VWAP, not session VWAP and ' +
      'not executable depth-walk price. Actual tradeBar.vwapFp remains the separate canonical trade ' +
      'calculation.',
    guards: [
      'Zero total volume unavailable.',
      'Keep source kind, window/reset and approximation explicit.',
    ],
  },
  {
    formulaId: 'F13', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'REUSE',
    name: 'Relative volume',
    unit: 'ratio',
    skillIds: ['S03', 'S05'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/features/indicators.ts'],
    equationLatex: 'RVOL_t=V_t/\\left(n^{-1}\\sum_{j=1}^{n}V_{t-j}\\right)',
    requiredInputs: ['Current closed-bar base volume', 'Prior base-volume window'],
    implementationSemantics:
      'Reuse relVol20; the denominator excludes the signal candle and currently accepts a positive ' +
      'partial-history mean. Exact window count remains visible.',
    guards: [
      'Zero/unknown baseline is unavailable.',
      'Wash/sybil activity can inflate volume; high RVOL is not source independence.',
    ],
  },
  {
    formulaId: 'F14', formulaVersion: '1', family: 'TECHNICAL', implementationStatus: 'REUSE',
    name: 'On-balance volume',
    unit: 'cumulative base quantity',
    skillIds: ['S02', 'S05'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/features/indicators.ts'],
    equationLatex: 'OBV_t=OBV_{t-1}+\\operatorname{sgn}(C_t-C_{t-1})V_t',
    requiredInputs: ['Closed close changes and base volume'],
    implementationSemantics:
      'Reuse obv; canonical starts at0 and does not add first-bar volume. Preserve the original ' +
      'start/checkpoint. Candle-sign OBV is not aggressor CVD.',
    guards: ['Path/reset identity matters.', 'Equal closes add zero regardless of volume.'],
  },
  {
    formulaId: 'F15', formulaVersion: '1', family: 'CHART', implementationStatus: 'REUSE',
    name: 'Candle body fraction',
    unit: '0 to 1 ratio',
    skillIds: ['S02'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/features/indicators.ts', 'server/src/chart/analysis.ts'],
    equationLatex: 'B=\\lvert C-O\\rvert/(H-L)',
    requiredInputs: ['One closed valid candle'],
    implementationSemantics:
      'Reuse closedCandleMotion.bodyFraction and chart geometry. Canonical zero-range value is0; ' +
      'annotate FLAT_BAR rather than asserting reversal.',
    guards: ['Valid OHLC must bound open/close.', 'A large body is not a calibrated probability.'],
  },
  {
    formulaId: 'F16', formulaVersion: '1', family: 'CHART', implementationStatus: 'EXTEND',
    name: 'Upper and lower wick fractions',
    unit: 'two ratios in 0 to 1',
    skillIds: ['S02'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/chart/analysis.ts'],
    equationLatex: 'W_u=\\frac{H-\\max(O,C)}{H-L},\\quad W_l=\\frac{\\min(O,C)-L}{H-L}',
    requiredInputs: ['One closed valid candle'],
    implementationSemantics:
      'Expose the numeric wick operands already used by pin-bar recognition. Do not create another pin ' +
      'recognizer. Current pin hypotheses use body<=0.35 and corresponding wick>=0.60.',
    guards: [
      'Zero range has no directional wick evidence.',
      'Threshold changes are versioned hypotheses, not runtime knobs.',
    ],
  },
  {
    formulaId: 'F17', formulaVersion: '1', family: 'CHART', implementationStatus: 'REUSE',
    name: 'Causally confirmed pivot',
    unit: 'boolean with origin and confirmation time',
    skillIds: ['S02'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/chart/analysis.ts'],
    equationLatex: 'PH(i;k)=\\mathbf1[H_i>H_j\\ \\forall j\\in[i-k,i+k]\\setminus\\{i\\}],\\quad PL\\text{ mirrors minima}',
    requiredInputs: ['Contiguous closed bars through i+k', 'Their availability times'],
    implementationSemantics:
      'Reuse strict two-left/two-right pivots (k=2). The pivot originates at i but is knowable only when ' +
      'all confirming observations are available. It is not FeatureSnapshot prior10 swing extrema.',
    guards: [
      'Equal-high/low ties follow strict existing predicate; future confirmation cannot appear early.',
    ],
  },
  {
    formulaId: 'F18', formulaVersion: '1', family: 'CHART', implementationStatus: 'REUSE',
    name: 'ATR-normalized regression slope',
    unit: 'ATR units per bar',
    skillIds: ['S02', 'S05'],
    prerequisiteFormulaIds: ['F03'],
    ownerPaths: ['server/src/features/indicators.ts', 'server/src/chart/analysis.ts'],
    equationLatex: '\\beta=\\frac{\\sum_i(i-\\bar i)(C_i-\\bar C)}{\\sum_i(i-\\bar i)^2},\\quad T=\\beta/ATR',
    requiredInputs: ['20 equally spaced closed closes', 'F03 with known contiguous input history'],
    implementationSemantics:
      'FeatureEngine projects the 20-bar price slope normalized by its canonical Wilder ATR14. ' +
      'The chart reports the observation, operands and receipt cutoff for research.',
    guards: [
      'ATR must be positive and the source history must be contiguous and available by the observation.',
      'Statistical significance requires a separate study.',
    ],
  },
  {
    formulaId: 'F19', formulaVersion: '1', family: 'CHART', implementationStatus: 'EXTEND',
    name: 'Prior-channel breakout distance',
    unit: 'ATR units',
    skillIds: ['S02', 'S03'],
    prerequisiteFormulaIds: ['F03'],
    ownerPaths: ['server/src/features/indicators.ts', 'server/src/chart/analysis.ts'],
    equationLatex: 'D_+=(C_t-\\max_{j=1..n}H_{t-j})/ATR_t,\\quad D_-=(\\min_{j=1..n}L_{t-j}-C_t)/ATR_t',
    requiredInputs: ['Prior n-bar channel excluding signal', 'Closed signal close', 'F03'],
    implementationSemantics:
      'Reuse prior20/55 Donchian levels and existing breakout detection; expose normalized distance. ' +
      'Positive directional value means close outside that prior boundary. Record whether denominator is ' +
      'current ATR or prior ATR; this definition uses current closed ATR.',
    guards: [
      'Missing full channel/ATR is unavailable; current bar must never raise its own breakout boundary.',
    ],
  },
  {
    formulaId: 'F20', formulaVersion: '1', family: 'CHART', implementationStatus: 'REUSE',
    name: 'Confirmed market-structure direction',
    unit: '-1,0,+1 categorical index',
    skillIds: ['S02', 'S04'],
    prerequisiteFormulaIds: ['F17'],
    ownerPaths: ['server/src/chart/analysis.ts'],
    equationLatex: 'S=\\mathbf1[H_2>H_1\\land L_2>L_1]-\\mathbf1[H_2<H_1\\land L_2<L_1]',
    requiredInputs: ['Two latest causally confirmed highs and lows'],
    implementationSemantics:
      'Reuse current HH/HL versus LH/LL structure; H1/H2 and L1/L2 are pivot prices in valid temporal ' +
      'order, not arbitrary candle highs. Zero means mixed/nontrend under this rule, not missing.',
    guards: ['Insufficient confirmed pivots remains unavailable, not zero.'],
  },
  {
    formulaId: 'F21', formulaVersion: '1', family: 'CHART', implementationStatus: 'EXTEND',
    name: 'Sweep-and-reclaim geometry',
    unit: 'boolean with normalized excursion',
    skillIds: ['S02', 'S03', 'S20'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/chart/analysis.ts'],
    equationLatex: ' S_{\\rm high}=\\mathbf1[H_t>R_{\\rm prior}\\land C_t\\le R_{\\rm prior}],\\quad S_{\\rm low}=\\mathbf1[L_t<S_{\\rm prior}\\land C_t\\ge S_{\\rm prior}]',
    requiredInputs: ['Prior resistance/support', 'Closed signal candle', 'Optional F03'],
    implementationSemantics:
      'Reuse sweep hypotheses; optionally expose penetration/ATR and reentry/ATR from same operands. ' +
      'This observes a level breach followed by reentry, not actual hidden stops or institutional ' +
      'intent. Canonical reentry ties are inclusive: close at the prior level is permitted.',
    guards: ['Do not call it proven liquidity manipulation; exact boundary/tie policy is versioned.'],
  },
  {
    formulaId: 'F22', formulaVersion: '1', family: 'CHART', implementationStatus: 'EXTEND',
    name: 'Three-candle non-overlap gap',
    unit: 'ATR units',
    skillIds: ['S02', 'S20'],
    prerequisiteFormulaIds: ['F03'],
    ownerPaths: ['server/src/chart/analysis.ts'],
    equationLatex: 'G_+=\\max(0,L_t-H_{t-2})/ATR_t,\\quad G_-=\\max(0,L_{t-2}-H_t)/ATR_t',
    requiredInputs: ['Three closed contiguous candles', 'F03'],
    implementationSemantics:
      'Reuse existing FVG/non-overlap hypotheses and expose raw zone boundaries plus normalized size. ' +
      'Recognition is descriptive; later mitigation/invalidation must be tracked causally.',
    guards: ['A gap is not proof it will fill; no presumed hidden order block.'],
  },
  {
    formulaId: 'F23', formulaVersion: '1', family: 'MICROSTRUCTURE', implementationStatus: 'REUSE',
    name: 'Quoted bid-ask spread',
    unit: 'basis points',
    skillIds: ['S31', 'S32', 'S51'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/market/orderFlow.ts', 'server/src/market/quality.ts'],
    equationLatex: 'Spread_{\\rm bps}=10^4(a-b)/[(a+b)/2]',
    requiredInputs: ['Coherent current best bid b and ask a'],
    implementationSemantics:
      'Reuse existing depth/quality spread. observedDepth stores a finer integer milli-bps ' +
      'representation; normalize once at the projection boundary. Research samples are not executable ' +
      'books.',
    guards: [
      'Current canonical book requires 0<b<a (strictly uncrossed), valid sequence and freshness; locked/crossed books fail.',
    ],
  },
  {
    formulaId: 'F24', formulaVersion: '1', family: 'MICROSTRUCTURE', implementationStatus: 'REUSE',
    name: 'Signed top-depth imbalance',
    unit: '-1 to 1 ratio, projected from integer bps',
    skillIds: ['S51'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/market/orderFlow.ts'],
    equationLatex: 'I_D=\\frac{\\sum_{\\ell=1}^{L}q^b_\\ell-\\sum_{\\ell=1}^{L}q^a_\\ell}{\\sum_{\\ell=1}^{L}q^b_\\ell+\\sum_{\\ell=1}^{L}q^a_\\ell}',
    requiredInputs: ['Same-count nearest tracked levels per side', 'Base quantities'],
    implementationSemantics:
      'Reuse observedDepth top<=10 base-quantity imbalance. It is different from bookImpact bid ' +
      'quote-notional share inside +/-1%; retain separate semantic IDs/fields.',
    guards: ['Displayed orders may cancel; imbalance is not committed future demand.'],
  },
  {
    formulaId: 'F25', formulaVersion: '1', family: 'MICROSTRUCTURE', implementationStatus: 'REUSE',
    name: 'Top-of-book weighted midpoint',
    unit: 'quote per base',
    skillIds: ['S51'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/market/orderFlow.ts'],
    equationLatex: 'P_w=(a q_b+b q_a)/(q_b+q_a)',
    requiredInputs: ['Best bid/ask and same-unit displayed sizes'],
    implementationSemantics:
      'Reuse micropriceFp but label precisely as L1 weighted midpoint. It is not a fitted full ' +
      'microprice model.',
    guards: ['Not an executable fill or automatically predictive fair value.'],
  },
  {
    formulaId: 'F26', formulaVersion: '1', family: 'MICROSTRUCTURE', implementationStatus: 'REUSE',
    name: 'Aggressor volume delta',
    unit: 'base quantity per stated window',
    skillIds: ['S51'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/market/tradeBars.ts', 'server/src/market/orderFlow.ts'],
    equationLatex: '\\Delta V_W=\\sum_{j\\in W}s_jq_j,\\quad s_j=+1\\text{ buyer-initiated},-1\\text{ seller-initiated}',
    requiredInputs: [
      'Verified trade/swap direction',
      'Base quantity',
      'Complete or explicitly bounded observed window',
    ],
    implementationSemantics:
      'Reuse canonical buyBase/sellBase and footprint delta. Direction is from validated aggressor/route ' +
      'semantics, not candle color.',
    guards: ['Unknown trade side cannot be guessed from price alone.'],
  },
  {
    formulaId: 'F27', formulaVersion: '1', family: 'MICROSTRUCTURE', implementationStatus: 'REUSE',
    name: 'Cumulative volume delta within a declared segment',
    unit: 'base quantity with reset identity',
    skillIds: ['S51'],
    prerequisiteFormulaIds: ['F26'],
    ownerPaths: ['server/src/market/orderFlow.ts', 'server/src/market/orderFlowEvidence.ts'],
    equationLatex: 'CVD_t=CVD_{t_0}+\\sum_{u=t_0+1}^{t}\\Delta V_u',
    requiredInputs: ['F26 sequence', 'Explicit reset/continuity'],
    implementationSemantics:
      'Current S51 resets CVD in its bounded sample. Preserve that scope; do not label it continuous ' +
      'session/day CVD. A future continuous stream needs durable continuity and gap recovery.',
    guards: ['Gap/reorg/reset changes segment identity; do not bridge unknown flow.'],
  },
  {
    formulaId: 'F28', formulaVersion: '1', family: 'MICROSTRUCTURE', implementationStatus: 'REUSE',
    name: 'Depth-walk execution price',
    unit: 'quote per base',
    skillIds: ['S31', 'S32', 'S33'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/market/quality.ts'],
    equationLatex: '\\bar P(Q)=\\frac{\\sum_\\ell p_\\ell u_\\ell}{Q},\\quad\\sum_\\ell u_\\ell=Q',
    requiredInputs: ['Fresh executable-side book', 'Requested base quantity Q'],
    implementationSemantics:
      'Reuse walkBook/bookImpact with partial final level. Only call it full-size executable estimate ' +
      'when filledFully and all source guards pass. Actual OMS receipt remains authoritative for fills. ' +
      'A partial-walk average divides by actually filled Q_f, not requested Q; this full-size equation ' +
      'applies only when Q_f=Q.',
    guards: ['Q>0; insufficient depth is not a ticker-priced completion.'],
  },
  {
    formulaId: 'F29', formulaVersion: '1', family: 'MICROSTRUCTURE', implementationStatus: 'REUSE',
    name: 'Adverse impact versus midpoint',
    unit: 'basis points',
    skillIds: ['S31', 'S32', 'S40'],
    prerequisiteFormulaIds: ['F28'],
    ownerPaths: ['server/src/market/quality.ts'],
    equationLatex: 'Impact_{\\rm bps}=10^4\\,d\\,(\\bar P(Q)-m)/m,\\quad d=+1\\text{ buy},-1\\text{ sell}',
    requiredInputs: ['F28', 'Coherent midpoint m', 'Side'],
    implementationSemantics:
      'Reuse existing impact under valid normal books, where the adverse expression agrees with its ' +
      'absolute-midpoint distance. Keep slippage relative to best quote separately named. For AMMs use ' +
      'the route owner\'s comparable net-size quote, not L2 assumptions.',
    guards: ['Invalid sign/book benchmark is rejected, not absolute-valued to hide inconsistent inputs.'],
  },
  {
    formulaId: 'F30', formulaVersion: '1', family: 'MICROSTRUCTURE', implementationStatus: 'REUSE',
    name: 'Volume-at-price profile',
    unit: 'base quantity by declared price bucket',
    skillIds: ['S51'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/market/orderFlow.ts', 'server/src/market/tradeBars.ts'],
    equationLatex: 'V_k=\\sum_j q_j\\,\\mathbf1[p_j\\in B_k],\\quad POC=\\arg\\max_k V_k',
    requiredInputs: ['Validated trade prices/quantities', 'Existing exact observed-price cell identity'],
    implementationSemantics:
      'Reuse observed profile and POC, whose current cells are exact observed prices B_k={p_k}; ' +
      'configurable aggregation into tick bins is a separately versioned extension. Existing70% value ' +
      'area grows from POC toward the larger adjacent observed volume, lower price wins ties. Retain ' +
      'actual bounded sample/cell coverage, not session-wide claims.',
    guards: ['Bucket width/ties/version matter; truncated profile must not be complete.'],
  },
  {
    formulaId: 'F31', formulaVersion: '1', family: 'FUTURES', implementationStatus: 'REUSE',
    name: 'Mark-index premium',
    unit: 'basis points',
    skillIds: ['S08', 'S10'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/providers/binanceFuturesResearch.ts'],
    equationLatex: 'Premium_{\\rm bps}=10^4(M-I)/I',
    requiredInputs: ['Same-contract coherent mark M and index I'],
    implementationSemantics:
      'The USD-M decoder retains mark and index from the same premium-index response. ' +
      'The DEEP research projection keeps the provider time, local availability, receipt and expiry.',
    guards: ['Both prices must be finite and positive.', 'The symbol and source timestamps must match.',
      'Evidence expires independently of the candle snapshot.'],
  },
  {
    formulaId: 'F32', formulaVersion: '1', family: 'FUTURES', implementationStatus: 'INPUT_BLOCKED',
    name: 'Open-interest relative change',
    unit: 'fraction',
    skillIds: ['S07'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/providers/binanceFuturesResearch.ts', 'server/src/choice/dualRuntime.ts'],
    equationLatex: '\\Delta OI=OI_t/OI_{t-h}-1',
    requiredInputs: ['At least two same-scope OI quantity observations'],
    implementationSemantics:
      'One OI sample exists; durable comparable history is needed. Use contract/base quantity ' +
      'consistently, not USD notional whose change may simply reflect price.',
    guards: ['Previous OI<=0 or contract rollover is unavailable/different cohort.'],
  },
  {
    formulaId: 'F33', formulaVersion: '1', family: 'FUTURES', implementationStatus: 'EXTEND',
    name: 'Linear-contract notional',
    unit: 'quote currency',
    skillIds: ['S09', 'S26'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/choice/dpbm.ts', 'server/src/portfolio/marksContract.ts'],
    equationLatex: 'N=\\lvert q\\rvert M',
    requiredInputs: ['Signed base-equivalent exposure q', 'Mark M', 'Contract multiplier/specification'],
    implementationSemantics:
      'Analytical identity for linear quote-settled contracts; q is contracts times resolved base ' +
      'multiplier when needed. Reuse canonical planned/valuation projections; verified actual futures ' +
      'account marks are not implemented by adding this identity.',
    guards: ['Not valid unchanged for inverse contracts.'],
  },
  {
    formulaId: 'F34', formulaVersion: '1', family: 'FUTURES', implementationStatus: 'INPUT_BLOCKED',
    name: 'Linear gross unrealized P&L',
    unit: 'quote currency',
    skillIds: ['S09', 'S10', 'S30'],
    prerequisiteFormulaIds: [],
    ownerPaths: [
      'server/src/portfolio/marksContract.ts',
      'server/src/portfolio/executableMarks.ts',
      'server/src/lab/deepBundleRehearsal.ts',
    ],
    equationLatex: 'U=q(M-E)',
    requiredInputs: ['Signed base-equivalent position q', 'Entry E', 'Venue mark M'],
    implementationSemantics:
      'Linear-contract gross mark P&L only. It excludes funding/fees and is distinct from executable ' +
      'liquidation value and settled ledger P&L. Extend the canonical valuation owner only after product ' +
      'qualification; model-only examples stay hypothetical. Existing marksContract/executableMarks are ' +
      'spot sell-book valuation; a product-qualified mark-PnL projection must remain distinct and must ' +
      'not replace executable equity.',
    guards: ['No fictitious futures positions or second P&L writer.'],
  },
  {
    formulaId: 'F35', formulaVersion: '1', family: 'FUTURES', implementationStatus: 'INPUT_BLOCKED',
    name: 'Funding cash flow',
    unit: 'quote currency',
    skillIds: ['S06', 'S09'],
    prerequisiteFormulaIds: [],
    ownerPaths: [
      'server/src/providers/binanceFuturesResearch.ts',
      'server/src/lab/deepBundleRehearsal.ts',
      'server/src/portfolio/ledger.ts',
    ],
    equationLatex: 'CF_{\\rm funding}=-\\sum_k q_k M_k f_k',
    requiredInputs: [
      'Signed base-equivalent exposure at each event',
      'Applicable mark and funding rate',
      'Actual funding schedule',
    ],
    implementationSemantics:
      'Positive funding makes a long pay and a short receive under this convention. Current latest-rate ' +
      'research is not a complete settled funding ledger. Preserve nextFundingTime/interval metadata and ' +
      'actual applicable events; future rates are scenarios. Reuse hypothetical funding inputs/reserves ' +
      'in deepBundleRehearsal for research. Current ledger fundingHistory refers to DEPOSIT/WITHDRAW ' +
      'capital flows; perpetual funding settlement is absent and requires a separately reviewed ' +
      'canonical financial schema change. Never post it as a deposit/withdrawal.',
    guards: ['Do not hardcode every8h or treat latest rate as guaranteed future payment.'],
  },
  {
    formulaId: 'F36', formulaVersion: '1', family: 'FUTURES', implementationStatus: 'REUSE',
    name: 'Venue-provided liquidation distance',
    unit: 'percent',
    skillIds: ['S09', 'S10', 'S35'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/risk/exitProtection.ts'],
    equationLatex: 'Buffer_{\\%}=100\\,d(M-L_{\\rm venue})/M,\\quad d=+1\\ (LONG),\\ -1\\ (SHORT)',
    requiredInputs: [
      'Fresh mark',
      'Venue-calculated liquidation price',
      'Side and coherent margin account evidence',
    ],
    implementationSemantics:
      'Already in assessExitProtection, research-only with no production caller found. Reuse its buffer ' +
      'comparison to stressMovePct+reservePct. Do not implement a generic leverage-derived liquidation ' +
      'price.',
    guards: ['Missing/zero liquidation or wrong margin mode is unverified, not infinitely safe.'],
  },
  {
    formulaId: 'F37', formulaVersion: '1', family: 'MEMECOIN', implementationStatus: 'INPUT_BLOCKED',
    name: 'Unique-buyer growth',
    unit: 'fraction',
    skillIds: ['S36'],
    prerequisiteFormulaIds: [],
    ownerPaths: [
      'server/src/providers/solanaPumpSwaps.ts',
      'server/src/market/flinQueue.ts',
      'server/src/market/tradeBars.ts',
    ],
    equationLatex: 'g_U=U_W/U_{W^-}-1',
    requiredInputs: [
      'Complete comparable adjacent windows',
      'Verified buy participants',
      'Canonical owner-address policy',
    ],
    implementationSemantics:
      'Current bounded Pump sample cannot support full-window buyer growth. Reuse trade participant ' +
      'extraction but add complete-window coverage/identity evidence first.',
    guards: ['Wallets are not independent humans; split wallets/sybil behavior remains possible.'],
  },
  {
    formulaId: 'F38', formulaVersion: '1', family: 'MEMECOIN', implementationStatus: 'INPUT_BLOCKED',
    name: 'Quote-volume velocity',
    unit: 'quote currency per second',
    skillIds: ['S36', 'S51'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/market/tradeBars.ts', 'server/src/market/flinQueue.ts'],
    equationLatex: '\\lambda_V=V_{\\rm quote,W}/\\Delta t_W',
    requiredInputs: ['Canonical quote volume', 'Window duration and coverage'],
    implementationSemantics:
      'Complete-window quote-volume velocity requires continuous comparable coverage not established by ' +
      'the current bounded Pump sample. Keep that sample as diagnostic activity only. Reuse canonical ' +
      'trade normalization, retaining original quoteAmountAtomic and its rounding/precision lineage; ' +
      'tradeBars quoteVolumeFp currently reconstructs price-times-base quantity at fixed scale rather ' +
      'than preserving every original quote atom.',
    guards: [
      'Do not divide a few sampled transactions by a desired whole5m window and call it market velocity.',
      'Duration must be positive and comparable.',
      'Tiny-token price/amount normalization that cannot preserve required nonzero precision is UNSUPPORTED_PRECISION, never fabricated zero.',
    ],
  },
  {
    formulaId: 'F39', formulaVersion: '1', family: 'MEMECOIN', implementationStatus: 'INPUT_BLOCKED',
    name: 'Volume-velocity acceleration',
    unit: 'quote currency per second squared',
    skillIds: ['S36'],
    prerequisiteFormulaIds: ['F38'],
    ownerPaths: ['server/src/market/tradeBars.ts', 'server/src/market/flinQueue.ts'],
    equationLatex: 'a_V=(\\lambda_{V,W}-\\lambda_{V,W^-})/\\Delta t',
    requiredInputs: ['F38 on comparable complete windows', 'Window-center separation'],
    implementationSemantics:
      'Uses equal-policy rates and actual spacing; not raw transaction-count acceleration. Requires ' +
      'continuity that the current tiny sample does not establish.',
    guards: ['Sampling schedule changes or different quote currencies invalidate comparison.'],
  },
  {
    formulaId: 'F40', formulaVersion: '1', family: 'MEMECOIN', implementationStatus: 'INPUT_BLOCKED',
    name: 'Top-K holder concentration',
    unit: '0 to 1 fraction',
    skillIds: ['S38'],
    prerequisiteFormulaIds: [],
    ownerPaths: [
      'server/src/providers/solanaRpc.ts',
      'server/src/safety/safety.ts',
      'server/src/knowledge/cognitive/registry.ts',
    ],
    equationLatex: 'C_K=\\sum_{i=1}^{K}b_{(i)}/S_{\\rm scope}',
    requiredInputs: [
      'Complete same-slot eligible owner balances',
      'Declared exclusion/aggregation policy',
      'S_scope=sum eligible balances',
    ],
    implementationSemantics:
      'Sort aggregate owner-address balances, not token accounts mistaken for people. Explicitly version ' +
      'exclusions such as protocol custody; preserve unknown ownership. Largest20-token-accounts RPC ' +
      'alone is not complete owner distribution.',
    guards: ['No full-supply/holder claim from a top-account subset.'],
  },
  {
    formulaId: 'F41', formulaVersion: '1', family: 'MEMECOIN', implementationStatus: 'INPUT_BLOCKED',
    name: 'Holder Herfindahl concentration',
    unit: '0 to 1 index',
    skillIds: ['S38'],
    prerequisiteFormulaIds: ['F40'],
    ownerPaths: ['server/src/providers/solanaRpc.ts', 'server/src/safety/safety.ts'],
    equationLatex: 'HHI=\\sum_i w_i^2,\\quad w_i=b_i/S_{\\rm scope}',
    requiredInputs: ['Same full owner-scope distribution as F40'],
    implementationSemantics:
      'Reuse the same holder snapshot, not a second source/score. If only top accounts are known, any ' +
      'partial bound must be labeled as such, never published as full HHI.',
    guards: ['Split addresses can conceal beneficial-owner concentration.'],
  },
  {
    formulaId: 'F42', formulaVersion: '1', family: 'MEMECOIN', implementationStatus: 'INPUT_BLOCKED',
    name: 'Verified net liquidity withdrawal at fixed prices',
    unit: 'fraction of initial scoped pool value',
    skillIds: ['S36', 'S40', 'S35'],
    prerequisiteFormulaIds: [],
    ownerPaths: [
      'server/src/providers/solanaRpc.ts',
      'server/src/market/flinQueue.ts',
      'server/src/safety/safety.ts',
      'server/src/risk/exitProtection.ts',
    ],
    proposedOwnerPaths: ['server/src/providers/solanaPoolLiquidity.ts'],
    equationLatex: 'W_L=\\frac{\\sum_e\\sum_a p_a^0(\\mathrm{removed}_{e,a}-\\mathrm{added}_{e,a})}{L_0}',
    requiredInputs: [
      'Verified LP add/remove events',
      'Fixed initial asset prices',
      'Initial value L0 for same pools/window',
    ],
    implementationSemantics:
      'Exclude swaps, fee collection and price-only TVL changes. Negative value means net additions. ' +
      'Full event coverage and pool-type decoding are required. Also retain gross removals/path so later ' +
      'additions do not erase a past withdrawal incident. Existing Pump swap decoder is not an LP-event ' +
      'decoder; this input path is new and must preserve finalized event provenance.',
    guards: ['L0 must be positive and pool scope stable.'],
  },
  {
    formulaId: 'F43', formulaVersion: '1', family: 'MEMECOIN', implementationStatus: 'INPUT_BLOCKED',
    name: 'Constant-product curve output',
    unit: 'output token units before separately modeled output charges',
    skillIds: ['S39', 'S40'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/providers/solanaQuoteEvidence.ts', 'server/src/providers/raydiumQuote.ts'],
    equationLatex: '\\Delta y_{\\rm curve}=\\frac{y\\,a}{x+a},\\quad a=\\text{net input reaching the curve}',
    requiredInputs: [
      'Verified CPMM pool type',
      'Spendable reserves x/y',
      'Pinned fee/transfer/rounding model',
      'Net curve input a',
    ],
    implementationSemantics:
      'A scoped analytical/model-check formula, not a new router. For a simple input-only fee f, ' +
      'a=(1-f)Δx. Actual Raydium CPMM may have creator/output/Token-2022 charges and reserve exclusions; ' +
      'use its pinned semantics. CLMM/bonding curves are different.',
    guards: [
      'Do not apply to CLMM, launch bonding curves or arbitrary multi-hop routes.',
      'x and a share input-token units; y uses output-token units. Apply positive reserve and representability checks.',
    ],
  },
  {
    formulaId: 'F44', formulaVersion: '1', family: 'MEMECOIN', implementationStatus: 'REUSE',
    name: 'Conservative quoted round-trip cost fraction',
    unit: 'fraction, optional bps projection',
    skillIds: ['S39', 'S40'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/providers/solanaQuoteEvidence.ts', 'server/src/providers/raydiumQuote.ts'],
    equationLatex: 'c_{\\rm rt}=\\max(0,Q_{\\rm in}-Q_{\\rm returned,min})/Q_{\\rm in}',
    requiredInputs: [
      'Canonical buy quote',
      'Sell quote for buy minimum acquired quantity',
      'Exact intended size and freshness',
    ],
    implementationSemantics:
      'Reuse minimumRoundTripCost exact lamport arithmetic. Preserve INDICATIVE_ONLY, ' +
      'allInCostKnown:false and tradingAuthority:false. It excludes unmodeled network ' +
      'fees/tips/settlement failure and is not an actual sell test.',
    guards: [
      'Both legs must chain exact amounts; current tiny research quote cannot certify a larger order.',
    ],
  },
  {
    formulaId: 'F45', formulaVersion: '1', family: 'DECISION_EVALUATION', implementationStatus: 'NEW_IN_OWNER',
    name: 'Feature-conditioned class probabilities',
    unit: 'probability per exact target class',
    skillIds: ['S16', 'S17', 'S18', 'S50'],
    prerequisiteFormulaIds: [],
    ownerPaths: [
      'server/src/ditas/directionForecast.ts',
      'server/src/knowledge/research.ts',
      'server/src/ditas/calibration.ts',
    ],
    equationLatex: 'z_k=b_k+w_k^\\top x,\\quad p_k=\\frac{\\exp(z_k-\\max_j z_j)}{\\sum_j\\exp(z_j-\\max_j z_j)}',
    requiredInputs: [
      'Frozen selected formula features',
      'Training-only preprocessing',
      'Versioned fitted model and separate calibrator',
    ],
    implementationSemantics:
      'Proposed small conditional challenger under existing forecasting/research owners. Current ' +
      'empirical forecaster stays baseline. Softmax normalization alone does not calibrate chart ' +
      'weights; coefficients must be trained and evaluated on exact target/horizon/venue cohorts. ' +
      'Current calibration.ts computes metrics; fitted calibrator production is new research/artifact ' +
      'work, not an existing capability.',
    guards: [
      'No arbitrary hand-picked coefficients or treating heuristic scenario weights as learned probabilities.',
    ],
  },
  {
    formulaId: 'F46', formulaVersion: '1', family: 'DECISION_EVALUATION', implementationStatus: 'NEW_IN_OWNER',
    name: 'Cost-adjusted strategy expectancy',
    unit: 'R per trade for one exact strategy/outcome definition',
    skillIds: ['S17', 'S24', 'S25', 'S31'],
    prerequisiteFormulaIds: [],
    ownerPaths: [
      'server/src/lab/backtest.ts',
      'server/src/lab/qualification.ts',
      'server/src/ditas/evaluation.ts',
    ],
    equationLatex: '\\mathbb E[R_{\\rm net}\\mid x]=\\sum_k p_k(x)\\,\\mu_{R_{\\rm gross}\\mid k,x}-c_R(x)',
    requiredInputs: [
      'Qualified same-target probabilities',
      'Independently fitted conditional strategy payoffs',
      'Canonical cost/fill/funding model',
    ],
    implementationSemantics:
      'A research estimate feeding the existing Lab. Direction-class probability alone does not supply ' +
      'trade payoff magnitudes or stop/target path outcomes. Gross payoffs exclude the costs subtracted ' +
      'here; net samples must not be charged twice.',
    guards: ['No expected P&L from an opportunity score or arbitrary +1/-1 class payoffs.'],
  },
  {
    formulaId: 'F47', formulaVersion: '1', family: 'DECISION_EVALUATION', implementationStatus: 'REUSE',
    name: 'Risk-budget position quantity',
    unit: 'base quantity subject to exact lot rules',
    skillIds: ['S26', 'S29', 'S31', 'S32'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/risk/gate.ts', 'server/src/risk/quantity.ts', 'server/src/risk/exposure.ts'],
    equationLatex: 'Q=\\operatorname{floor}_{\\rm lot}\\!\\left(\\min\\!\\left[\\frac{B_{\\rm risk}}{\\ell_{\\rm unit}},Q_{\\rm cash},Q_{\\rm exposure},Q_{\\rm depth},Q_{\\rm venue}\\right]\\right)',
    requiredInputs: [
      'Existing risk budget',
      'Conservative permitted entry/stop and fees',
      'All canonical capacity/exposure/venue evidence',
    ],
    implementationSemantics:
      'Descriptive abstraction of existing canonical gating; limits may reduce or deny rather than all ' +
      'being literal divisions. Reuse gate and normalizeEntryQty. ℓ_unit is stop-loss-plus-cost under ' +
      'existing conservative assumptions, not merely |entry-stop|. Any futures/memecoin mechanics ' +
      'require their own reviewed scope. Current implementation is LONG spot/PAPER and includes hard ' +
      'denials. This formula does not establish futures or memecoin sizing support.',
    guards: ['No probability/Kelly-based risk increase; floors never round up to meet minimums.'],
  },
  {
    formulaId: 'F48', formulaVersion: '1', family: 'DECISION_EVALUATION', implementationStatus: 'REUSE',
    name: 'Scenario expected shortfall',
    unit: 'loss in R for retained closed backtest trades',
    skillIds: ['S28', 'S25'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/knowledge/research.ts'],
    equationLatex: 'ES_\\alpha=\\min_{\\eta}\\left[\\eta+\\frac{1}{N(1-\\alpha)}\\sum_{i=1}^{N}\\max(L_i-\\eta,0)\\right]',
    requiredInputs: [
      'Retained simulated closed trades with loss equal to negative net R',
      'Equal weights with alpha 0.95',
    ],
    implementationSemantics:
      'The Academy walk-forward study averages the worst 5% of the equal-weight loss distribution, ' +
      'including fractional weight at the tail boundary. It reports the scenario count and tail mass.',
    guards: ['Sparse tail samples or missing crash scenarios limit the estimate.'],
  },
  {
    formulaId: 'F49', formulaVersion: '1', family: 'DECISION_EVALUATION', implementationStatus: 'REUSE',
    name: 'Multiclass Brier score',
    unit: '0 to 1 normalized score, lower better',
    skillIds: ['S17', 'S18', 'S50'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/ditas/calibration.ts', 'server/src/ditas/directionOutcomeEvidence.ts', 'server/src/ditas/service.ts'],
    equationLatex: 'BS=\\frac{1}{2N}\\sum_{i=1}^{N}\\sum_{k=1}^{3}(p_{ik}-y_{ik})^2',
    requiredInputs: ['Committed three-class forecasts', 'Verified one-hot target labels'],
    implementationSemantics:
      'DITAS preserves the original 0–2 raw multiclass score. The verified report exposes a named ' +
      '0–1 score by dividing the raw value by two.',
    guards: ['Not proof of calibration alone or profitability.'],
  },
  {
    formulaId: 'F50', formulaVersion: '1', family: 'DECISION_EVALUATION', implementationStatus: 'REUSE',
    name: 'Multiclass logarithmic loss',
    unit: 'nats per eligible prediction, lower better',
    skillIds: ['S17', 'S18', 'S50'],
    prerequisiteFormulaIds: [],
    ownerPaths: ['server/src/ditas/calibration.ts', 'server/src/ditas/directionForecast.ts'],
    equationLatex: 'LL=-N^{-1}\\sum_{i=1}^{N}\\log p_{i,y_i}',
    requiredInputs: ['Same registered cohort and verified labels as evaluation'],
    implementationSemantics:
      'Reuse DITAS log loss and record epsilon/clipping convention. Mathematically p_true=0 gives ' +
      'infinite loss; implementation clipping is an explicit numerical policy. This evaluates forecasts ' +
      'after outcomes, never provides future input.',
    guards: ['No aggregate across incompatible targets/horizons/versions.'],
  },
];

export type MathFormulaDefinition = FormulaSpec & Readonly<{
  definitionHash: string;
  financialAuthority: false;
}>;

export const MATH50_FORMULAS: readonly MathFormulaDefinition[] = Object.freeze(
  SPECS.map(spec => {
    const definition = {
      ...spec,
      skillIds: Object.freeze(spec.skillIds),
      prerequisiteFormulaIds: Object.freeze(spec.prerequisiteFormulaIds),
      ownerPaths: Object.freeze(spec.ownerPaths),
      ...(spec.proposedOwnerPaths ? { proposedOwnerPaths: Object.freeze(spec.proposedOwnerPaths) } : {}),
      requiredInputs: Object.freeze(spec.requiredInputs),
      guards: Object.freeze(spec.guards),
      financialAuthority: false as const,
    };
    return Object.freeze({ ...definition, definitionHash: payloadHash(definition) });
  }),
);

const BY_ID: ReadonlyMap<string, MathFormulaDefinition> = new Map(
  MATH50_FORMULAS.map(formula => [formula.formulaId, formula]),
);

export function math50Formula(id: string): MathFormulaDefinition | undefined {
  return BY_ID.get(id);
}

const implementationCounts: Record<FormulaImplementation, number> = {
  REUSE: 0, EXTEND: 0, NEW_IN_OWNER: 0, INPUT_BLOCKED: 0,
};
for (const formula of MATH50_FORMULAS) implementationCounts[formula.implementationStatus]++;

export const MATH50_CATALOG = Object.freeze({
  schemaVersion: 'brain.formula.catalog.v1' as const,
  use: 'DEFINITION_METADATA_ONLY' as const,
  count: MATH50_FORMULAS.length,
  implementationCounts: Object.freeze(implementationCounts),
  catalogHash: payloadHash(MATH50_FORMULAS),
  formulas: MATH50_FORMULAS,
  financialAuthority: false as const,
});
