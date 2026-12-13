import { useState, useEffect, useMemo, useRef } from 'react'
import { printDoc } from '../print.js'
import { encodePayload, decodePayload, shortenUrl, readPayloadFromHash, writeClipboard } from '../share.js'
import { todayInTokyo, isValidDateString } from '../lib/businessDate.js'
import { parseYen, remainingInputValue, validateDenpyoForOutput } from '../lib/denpyoValidation.js'
import { calculate, ratioTenths } from '../lib/denpyoCalc.js'
import { officeChoices } from '../lib/offices.js'
import { openedFromShinsei, takeImportRequest } from '../lib/importRequest.js'
// PDF とメールの部品は最初から読み込む（前は押したときに別のファイルを読み込んでいたので、公開し直すと古い画面のまま開いていたタブで
// 「Failed to fetch dynamically imported module」になり、PDF保存・メールが動かなかった。ユーザーの報告 2026-10-28）
import { denpyoPdfAttachment, downloadDenpyoPdf } from '../pdf-export.js'
import { addressList, mailtoFits, sendMailDraft } from '../lib/mailDraft.js'

/* ── 定数 ─────────────────────────────────── */
const DEFAULT_REMAINING = { housing: 200000, specific: 100000 }
const CARE_LEVELS = ['支援１', '支援２', '介護１', '介護２', '介護３', '介護４', '介護５']
const CATALOGS = ['ケアマックス', 'ウェルファン']
const TAX = 1.1
// 特定福祉用具の種目（複数選択可）
const SPECIFIC_CATEGORIES = [
  'シャワーチェア',
  '浴槽手すり',
  '浴槽台',
  '腰掛便座',
  'スロープ',
  '歩行器',
  '歩行補助杖',
  '移動用リフトのつり具',
  '自動排泄処理装置の交換可能備品',
  '排泄予測支援機器',
  '簡易浴槽',
]

// 業務アプリポータル(taiyo-portal)でログイン時に選んだ営業所名を引き継ぐ。
// この端末で既に営業所名を入力済みの場合は、そちらを優先する（上書きしない）。
const portalSessionOffice = () => {
  try {
    const raw = localStorage.getItem('taiyo_portal_session')
    const s = raw ? JSON.parse(raw) : null
    return s && s.office ? s.office : ''
  } catch {
    return ''
  }
}

let _seq = 0
const newItem = () => ({ id: ++_seq, amount: 0, cost: 0, catalog: 'ケアマックス', productName: '', color: '' })
const fmt = (n) => `¥${Math.round(n || 0).toLocaleString()}`
// 税抜は切り上げ（例: 39,680 → 36,073、80,900 → 73,546）
const exTax = (n) => Math.ceil((n || 0) / TAX)

/* 計算ロジックは ../lib/denpyoCalc.js（生活保護・整数の負担割合） */

/* ── 印刷用の配色（白黒印刷でも判別できる濃さにしている）。
   見出し・項目名・合計は、画面と同じ薄い緑（ユーザーの答え「すべてお願いします」2026-10-28。前は薄い水色。白黒での濃さは前とほぼ同じ） ── */
const PRINT_HEAD_BG = '#d1fae5'    // 表の見出し行
const PRINT_LABEL_BG = '#ecfdf5'   // 項目名セル
const PRINT_EXTAX_BG = '#fef9c3'   // 税抜の列
const PRINT_TOTAL_BG = '#a7f3d0'   // ご利用者お支払い合計

/* ── スタイル定数 ─────────────────────────────── */
// 画面の色・書体は「申請書・見積書作成」（太陽ポータルの jutaku-mitsumori/）にそろえる（ユーザーの指示「売上伝票発行依頼の色合いは水色ではなく、
// 申請書見積もりアプリと同様の色合い、書体などで統一感を持たせてください」2026-10-28）：濃い緑（#14532d）の見出しの帯・薄い緑灰の地・白い枠・
// ボタンは白（保存は薄い青・印刷は薄い水色。申請書・見積書作成の Btn と同じ）。印刷・PDF の伝票の色は変えない
const toolBtn = 'h-11 px-4 rounded-lg border text-base font-bold shadow-sm disabled:opacity-60'
// 上の段（印刷・保存・メール・設定）：スマホの幅では2つずつ並べる（4つ目の設定だけが1段に残らないように）
const topBtn = `${toolBtn} grow basis-[40%] sm:grow-0 sm:basis-auto`
const card = 'bg-white rounded-xl shadow-sm border border-emerald-200 p-4'
const sectionTitle = 'text-base font-bold text-[#14532d] mb-3'
const fieldLabel = 'block text-sm font-bold text-slate-600 mb-1'
// 高さと文字サイズは用途ごとに付け替えるため、共通部分と分けておく
const inputCore = 'w-full rounded-xl border border-slate-200 bg-slate-50/80 px-3 font-semibold text-slate-800 placeholder:text-slate-400 focus:bg-white focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100 outline-none transition'
const baseInput = `${inputCore} h-11 text-lg`
const noSpin = '[-moz-appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:m-0'

/* ── 小コンポーネント ─────────────────────────── */
function OptionRow({ label, options, value, onChange, cols }) {
  return (
    <div>
      <span className={fieldLabel}>{label}</span>
      <div className={`grid gap-1 ${cols || `grid-cols-${options.length}`}`}>
        {options.map((o) => {
          const v = typeof o === 'object' ? o.value : o
          const lbl = typeof o === 'object' ? o.label : o
          const active = value === v
          return (
            <button
              key={v}
              type="button"
              onClick={() => onChange(v)}
              className={`h-11 rounded-lg text-base font-bold transition ${
                active
                  ? 'bg-[#14532d] text-white shadow-sm'
                  : 'bg-slate-100/80 text-slate-600 hover:bg-emerald-50 hover:text-[#14532d]'
              }`}
            >
              {lbl}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function MoneyInput({ value, onChange, placeholder }) {
  return (
    <div className="relative">
      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-base text-slate-400">¥</span>
      <input
        type="number"
        min="0"
        step="1"
        value={value || ''}
        // HTML属性だけでは貼り付け・IME入力を防げないため、状態へ入れる前にも正規化する
        onChange={(e) => onChange(parseYen(e.target.value))}
        placeholder={placeholder || '0'}
        className={`${baseInput} ${noSpin} pl-8 text-right`}
      />
    </div>
  )
}

/* 施工業者の欄：一度打った名前を覚えて ▼ のリストに出し、リストから消せる
   （ユーザーの指示「一度登録したら、次からリストに上げる。また、リストから削除もできる」2026-11-12）。
   ブラウザの datalist は消すボタンを付けられず、出方も端末で変わるので自前のリストにした。リストは設定の「施工業者の候補」と同じ（master.contractors）。
   覚えるのは、この欄に打って欄を離れたとき（Enter でも）だけ。申請書・見積書作成から入った名前や、リストから選んだ名前は覚え直さない
   （リストから消した名前が、印刷などのたびに戻ってこないように） */
function ContractorField({ value, onChange, options, onRemember, onRemove, placeholder }) {
  const [open, setOpen] = useState(false)
  const boxRef = useRef(null)
  const typed = useRef(false)
  useEffect(() => {
    if (!open) return undefined
    const close = (event) => { if (!boxRef.current?.contains(event.target)) setOpen(false) }
    const esc = (event) => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', esc)
    }
  }, [open])
  useEffect(() => { if (!options.length) setOpen(false) }, [options.length])
  const remember = () => {
    if (!typed.current) return
    typed.current = false
    onRemember(value)
  }
  // ▼・リストを押しても欄のフォーカスを外さない（打ちかけの字を覚えてしまわないように）
  const keepFocus = (event) => event.preventDefault()
  return (
    <div ref={boxRef} className="relative">
      <input
        type="text"
        value={value}
        onChange={(e) => { typed.current = true; onChange(e.target.value) }}
        onBlur={remember}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) remember() }}
        placeholder={placeholder}
        aria-label="施工業者"
        className={`${baseInput} ${options.length ? 'pr-12' : ''}`}
      />
      {options.length > 0 && (
        <button
          type="button"
          aria-label="施工業者のリストを開く"
          aria-expanded={open}
          onMouseDown={keepFocus}
          onClick={() => setOpen((o) => !o)}
          className="absolute right-1 top-1/2 -translate-y-1/2 h-9 w-10 rounded-md text-sm text-slate-500 hover:bg-slate-100"
        >
          ▼
        </button>
      )}
      {open && options.length > 0 && (
        <ul
          role="listbox"
          aria-label="施工業者のリスト"
          className="absolute left-0 right-0 z-20 mt-1 max-h-72 overflow-auto rounded-lg border border-slate-300 bg-white shadow-lg"
        >
          {options.map((name) => (
            <li key={name} className="flex items-center gap-1 border-b border-slate-100 last:border-b-0">
              <button
                type="button"
                role="option"
                aria-selected={name === value}
                onMouseDown={keepFocus}
                onClick={() => { typed.current = false; onChange(name); setOpen(false) }}
                className={`min-h-11 flex-1 break-all px-3 py-2 text-left text-base text-slate-800 hover:bg-emerald-50 ${name === value ? 'bg-emerald-50' : ''}`}
              >
                {name}
              </button>
              <button
                type="button"
                aria-label={`${name}をリストから削除`}
                onMouseDown={keepFocus}
                onClick={() => onRemove(name)}
                className="mr-1.5 h-8 shrink-0 rounded-md border border-slate-300 bg-white px-2.5 text-sm text-slate-600 hover:bg-slate-50"
              >
                削除
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/* ── メインコンポーネント ─────────────────────── */
const normalizeMasterLines = (value) => [
  ...new Set(
    String(value || '')
      .split(/\r?\n|、|,/)
      .map((item) => item.trim())
      .filter(Boolean),
  ),
]

const createMasterDraft = (master) => ({
  offices: (master?.offices || []).join('\n'),
  salesPersons: (master?.salesPersons || []).join('\n'),
  contractors: (master?.contractors || []).join('\n'),
  mailTo: master?.mailTo || '',
  mailCc: master?.mailCc || '',
})

/** PDFでメールの本文 */
function mailBody({ customerName, serviceType, issueDate, staff, url }) {
  return [
    'お疲れ様です。',
    '添付の通り、売上伝票の発行をお願いいたします。',
    '',
    `顧客名：${customerName ? `${customerName} 様` : ''}`,
    `サービス区分：${serviceType === 'specific' ? '特定福祉用具' : '住宅改修'}`,
    `施工（納品予定日）：${issueDate || ''}`,
    `担当者：${staff || ''}`,
    '',
    ...(url ? ['入力画面（同じ伝票を開けます）：', url, ''] : []),
    'よろしくお願いいたします。',
  ].join('\n')
}

function MasterSettingsPanel({ draft, onChange, onCancel, onSave }) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="master-settings-title"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel()
      }}
    >
      <form
        className="max-h-[calc(100vh-2rem)] w-full max-w-2xl overflow-y-auto rounded-xl border border-emerald-200 bg-white shadow-2xl shadow-slate-900/15"
        onSubmit={(event) => {
          event.preventDefault()
          onSave()
        }}
      >
        <div className="border-b border-emerald-200 bg-emerald-50 px-5 py-4">
          <h2 id="master-settings-title" className="text-lg font-bold text-[#14532d]">マスタ設定</h2>
          <p className="mt-1 text-sm font-semibold text-slate-500">
            営業所・担当者・工務店の候補を1行ずつ登録できます。伝票に入力した内容は自動で記憶され、次回はそのまま引き継がれます。
          </p>
        </div>
        <div className="grid gap-5 p-5 md:grid-cols-3">
          <section>
            <label className={fieldLabel} htmlFor="master-offices">営業所の候補</label>
            <textarea
              id="master-offices"
              rows={8}
              value={draft.offices}
              onChange={(event) => onChange({ ...draft, offices: event.target.value })}
              className={`${inputCore} min-h-40 resize-y py-2 text-base leading-7`}
              placeholder={'本社\n福岡営業所'}
            />
          </section>
          <section>
            <label className={fieldLabel} htmlFor="master-staff">担当者の候補</label>
            <textarea
              id="master-staff"
              rows={8}
              value={draft.salesPersons}
              onChange={(event) => onChange({ ...draft, salesPersons: event.target.value })}
              className={`${inputCore} min-h-40 resize-y py-2 text-base leading-7`}
              placeholder={'山田 太郎\n佐藤 花子'}
            />
          </section>
          <section>
            <label className={fieldLabel} htmlFor="master-contractors">施工業者の候補</label>
            <textarea
              id="master-contractors"
              rows={8}
              value={draft.contractors}
              onChange={(event) => onChange({ ...draft, contractors: event.target.value })}
              className={`${inputCore} min-h-40 resize-y py-2 text-base leading-7`}
              placeholder={'○○工務店\n△△建設'}
            />
          </section>
        </div>
        {/* PDFでメールの宛先。空ならメールのソフト（Thunderbird・Outlook）で入れる（ユーザーの話「送り先は、後で自分で設定する」2026-10-27） */}
        <div className="grid gap-5 px-5 pb-5 md:grid-cols-2">
          <section>
            <label className={fieldLabel} htmlFor="master-mail-to">メールの宛先</label>
            <input
              id="master-mail-to"
              type="text"
              inputMode="email"
              value={draft.mailTo}
              onChange={(event) => onChange({ ...draft, mailTo: event.target.value })}
              className={`${inputCore} h-11 text-base`}
              placeholder="例: jimu@example.co.jp（いくつかはカンマで区切る）"
            />
          </section>
          <section>
            <label className={fieldLabel} htmlFor="master-mail-cc">メールの CC</label>
            <input
              id="master-mail-cc"
              type="text"
              inputMode="email"
              value={draft.mailCc}
              onChange={(event) => onChange({ ...draft, mailCc: event.target.value })}
              className={`${inputCore} h-11 text-base`}
            />
          </section>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 bg-slate-50/80 px-5 py-4">
          <p className="text-sm font-semibold text-slate-500">手入力した内容も自動保存され、次回の起動時に復元されます。</p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="h-11 rounded-lg border border-slate-300 bg-white px-4 text-base font-bold text-slate-700 hover:bg-slate-50"
            >
              キャンセル
            </button>
            <button
              type="submit"
              className="h-11 rounded-lg border border-blue-200 bg-blue-50 px-5 text-base font-bold text-blue-800 shadow-sm hover:bg-blue-100"
            >
              保存して反映
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}

export default function UriageDenpyo({
  master = { offices: [], salesPersons: [], contractors: [] },
  setMaster = null,
  bridge = null,
  setBridge = null,
}) {
  const staffList = master.salesPersons || []
  const officeList = master.offices || []
  const contractorList = master.contractors || []
  const [salesOffice, setSalesOffice] = useState(() => portalSessionOffice() || localStorage.getItem('fukushi_salesOffice') || '')
  const selectableOffices = officeChoices(officeList, salesOffice)
  // 業務日は日本時間で判定する（UTC基準だとJST深夜0〜9時に前日になる）
  const today = todayInTokyo()

  /* state */
  const [serviceType, setServiceType] = useState('housing')
  const [issueDate, setIssueDate] = useState(today)
  // 基本情報（顧客名/住所/居宅名/担当ケアマネ）は bridge を唯一の真値源にする。
  // ループ防止のため UriageDenpyo の useState は持たず、直接 bridge を読み書きする。
  const customerName = bridge?.customerName ?? ''
  const customerAddress = bridge?.customerAddress ?? ''
  const officeName = bridge?.officeName ?? ''
  const careManager = bridge?.careManager ?? ''
  const setCustomerName = (v) => setBridge?.((prev) => prev ? { ...prev, customerName: v } : prev)
  const setCustomerAddress = (v) => setBridge?.((prev) => prev ? { ...prev, customerAddress: v } : prev)
  const setOfficeName = (v) => setBridge?.((prev) => prev ? { ...prev, officeName: v } : prev)
  const setCareManager = (v) => setBridge?.((prev) => prev ? { ...prev, careManager: v } : prev)
  const [customerType, setCustomerType] = useState('new')
  const [billingType, setBillingType] = useState('receipt')
  const [careLevel, setCareLevel] = useState('支援１')
  const [userRatio, setUserRatio] = useState(0.1)
  const [remaining, setRemaining] = useState('')
  const [showBalance, setShowBalance] = useState(false)
  const [items, setItems] = useState([newItem()])
  const [miyakoChecked, setMiyakoChecked] = useState(false)
  const [showExTax, setShowExTax] = useState(true)
  const [staff, setStaff] = useState(() => localStorage.getItem('fukushi_staff') || '')
  const [triedPrint, setTriedPrint] = useState(false)
  const [isSelfPay, setIsSelfPay] = useState(false)
  // 生活保護：自己負担は出さず、負担割合の分（calc.aid）を「対象内利用者負担額（生活保護・1割・切り上げ）」として出す（「介護扶助」とは書かない）
  const [welfare, setWelfare] = useState(false)
  const [showDetail, setShowDetail] = useState(false)
  const [contractor, setContractor] = useState(() => localStorage.getItem('fukushi_contractor') || '')
  const [contractorManual, setContractorManual] = useState(false)
  const [categories, setCategories] = useState([])
  const toggleCategory = (c) =>
    setCategories((prev) => (prev.includes(c) ? prev.filter((x) => x !== c) : [...prev, c]))
  const [shareUrl, setShareUrl] = useState('')
  const [shareMsg, setShareMsg] = useState('')
  const [pdfBusy, setPdfBusy] = useState(false)
  const [showMasterSettings, setShowMasterSettings] = useState(false)
  const [masterDraft, setMasterDraft] = useState(() => createMasterDraft(master))

  /* localStorage 永続化：一度入力した営業所・担当者・工務店は次回起動時にそのまま復元する */
  useEffect(() => { localStorage.setItem('fukushi_staff', staff) }, [staff])
  useEffect(() => { localStorage.setItem('fukushi_salesOffice', salesOffice) }, [salesOffice])
  useEffect(() => { localStorage.setItem('fukushi_contractor', contractor) }, [contractor])
  // 未入力のときだけ、マスタ登録の先頭を補助的に採用する（既定値の設定項目は廃止）
  useEffect(() => {
    const valid = officeList.filter((n) => (n || '').trim())
    if (!salesOffice && valid[0]) setSalesOffice(valid[0])
  }, [officeList, salesOffice])

  /* サービス区分変更：明細(金額/仕切り)はクリア、基本情報・属性は維持。
     前は serviceType が変わるたびに useEffect で消していたため、共有リンク・申請書・見積書作成から
     特定福祉用具の伝票を開くと、入れた明細・残高がすぐ消えていた → 画面のボタンで切り替えたときだけ消す */
  const changeServiceType = (next) => {
    if (next === serviceType) return
    setServiceType(next)
    setRemaining('')
    setMiyakoChecked(false)
    setItems([newItem()])
    if (next !== 'specific') setCategories([])
  }

  /* 受注簿「特例」セクション ⇄ 売上伝票 の双方向同期 */
  // bridge → 売上伝票（受信）
  useEffect(() => {
    if (!bridge || !bridge.enabled) return
    if (bridge.serviceType && bridge.serviceType !== serviceType) setServiceType(bridge.serviceType)
    if (Array.isArray(bridge.items)) {
      const fromBridge = JSON.stringify(
        bridge.items.map((b) => ({
          amount: Number(b.amount) || 0,
          cost: Number(b.cost) || 0,
          productName: b.productName || '',
          color: b.color || '',
        })),
      )
      const fromLocal = JSON.stringify(
        items.map((b) => ({
          amount: Number(b.amount) || 0,
          cost: Number(b.cost) || 0,
          productName: b.productName || '',
          color: b.color || '',
        })),
      )
      if (fromBridge !== fromLocal && bridge.items.length) {
        setItems(
          bridge.items.map((b, i) => ({
            id: b.id || Date.now() + i,
            amount: Number(b.amount) || 0,
            cost: Number(b.cost) || 0,
            productName: b.productName || '',
            modelNumber: '',
            colorSize: '',
            color: b.color || '',
            catalog: '',
          })),
        )
      }
    }
    if (bridge.customerType && bridge.customerType !== customerType) setCustomerType(bridge.customerType)
    if (bridge.billingType && bridge.billingType !== billingType) setBillingType(bridge.billingType)
    if (bridge.careLevel && bridge.careLevel !== careLevel) setCareLevel(bridge.careLevel)
    if (typeof bridge.userRatio === 'number' && bridge.userRatio !== userRatio) setUserRatio(bridge.userRatio)
    if (typeof bridge.isSelfPay === 'boolean' && bridge.isSelfPay !== isSelfPay) setIsSelfPay(bridge.isSelfPay)
    if (typeof bridge.remaining === 'number' && bridge.remaining !== remaining) setRemaining(bridge.remaining)
    if (typeof bridge.contractor === 'string' && bridge.contractor !== contractor) setContractor(bridge.contractor)
    if (Array.isArray(bridge.categories) && JSON.stringify(bridge.categories) !== JSON.stringify(categories)) {
      setCategories(bridge.categories)
    }
  }, [bridge])

  // 基本情報は bridge を直接読み書きするため、別途同期 useEffect は不要

  // 売上伝票 → bridge（送信）：常時。関数形 setBridge で安全に統合
  useEffect(() => {
    if (!setBridge) return
    const simpItems = items.map((it) => ({
      id: it.id,
      amount: Number(it.amount) || 0,
      cost: Number(it.cost) || 0,
      productName: it.productName || '',
      color: it.color || '',
    }))
    setBridge((prev) => {
      if (!prev) return prev
      const next = {
        serviceType,
        items: simpItems,
        customerType,
        billingType,
        careLevel,
        userRatio,
        isSelfPay,
        remaining,
        contractor,
        categories,
      }
      let diff = false
      for (const k of Object.keys(next)) {
        if (JSON.stringify(prev[k]) !== JSON.stringify(next[k])) {
          diff = true
          break
        }
      }
      return diff ? { ...prev, ...next } : prev
    })
  }, [serviceType, items, customerType, billingType, careLevel, userRatio, isSelfPay, remaining, contractor, categories])

  // 基本情報は input の onChange から直接 setBridge を呼ぶため、push useEffect は不要

  /* 共有リンク・申請書・見積書作成から受け取った内容を入れる */
  const applySales = (s) => {
    if (s.serviceType) setServiceType(s.serviceType)
    // 共有URLは外部から編集できるため、実在する日付のときだけ採用する
    if (isValidDateString(s.issueDate)) setIssueDate(s.issueDate)
    if (typeof s.salesOffice === 'string' && s.salesOffice) setSalesOffice(s.salesOffice)
    if (typeof s.customerName === 'string') setCustomerName(s.customerName)
    if (typeof s.customerAddress === 'string') setCustomerAddress(s.customerAddress)
    if (typeof s.officeName === 'string') setOfficeName(s.officeName)
    if (typeof s.careManager === 'string') setCareManager(s.careManager)
    if (s.customerType) setCustomerType(s.customerType)
    if (s.billingType) setBillingType(s.billingType)
    if (s.careLevel) setCareLevel(s.careLevel)
    if (typeof s.userRatio === 'number') setUserRatio(s.userRatio)
    setRemaining(typeof s.remaining === 'number' ? s.remaining : '')
    if (Array.isArray(s.items) && s.items.length) {
      setItems(s.items.map((it) => ({ ...newItem(), ...it, id: ++_seq })))
    }
    if (typeof s.miyakoChecked === 'boolean') setMiyakoChecked(s.miyakoChecked)
    if (typeof s.showExTax === 'boolean') setShowExTax(s.showExTax)
    if (typeof s.staff === 'string' && s.staff) setStaff(s.staff)
    if (typeof s.isSelfPay === 'boolean') setIsSelfPay(s.isSelfPay)
    setWelfare(s.welfare === true)
    if (typeof s.showDetail === 'boolean') setShowDetail(s.showDetail)
    if (typeof s.contractor === 'string' && s.contractor) setContractor(s.contractor)
    if (Array.isArray(s.categories)) setCategories(s.categories)
    else if (typeof s.category === 'string' && s.category) setCategories([s.category])
  }

  useEffect(() => {
    // 申請書・見積書作成の「🧾 売上伝票」から（この端末の中で受け取る。../lib/importRequest.js）
    if (openedFromShinsei(location.search)) {
      const s = takeImportRequest(localStorage)
      // 読み直したときにもう一度読まないよう、?from= を外す
      try {
        history.replaceState(null, '', `${location.pathname}${location.hash}`)
      } catch {
        // 外せなくても、依頼は消してあるので二度は入らない
      }
      if (s) {
        applySales(s)
        setShareMsg('申請書・見積書作成から読み込みました。')
        return
      }
    }
    const payload = decodePayload(readPayloadFromHash('uriage'))
    const s = payload?.sales
    if (!s) return
    applySales(s)
    setShareMsg('共有リンクから内容を読み込みました。')
    setShareUrl(location.href)
  }, [])

  /* 派生値 */
  const hasCost = serviceType === 'housing'
  const filledItems = items.filter((it) => it.amount > 0)
  const filledCount = filledItems.length
  const canMiyako = serviceType === 'specific' && filledCount >= 2
  const applyMiyako = canMiyako && miyakoChecked
  const total = items.reduce((s, it) => s + (it.amount || 0), 0)
  const totalCost = hasCost ? items.reduce((s, it) => s + (it.cost || 0), 0) : 0
  const profit = total - totalCost
  const profitRate = total > 0 ? ((profit / total) * 100).toFixed(1) : '0.0'
  // 印刷では入力された列だけを表示する
  const hasProductName = items.some((it) => (it.productName || '').trim())
  const hasColorInput = items.some((it) => (it.color || '').trim())
  const showPrintProductName = serviceType === 'specific' && hasProductName
  const showPrintColor = serviceType === 'specific' && hasColorInput

  const calc = useMemo(
    () => calculate({ items, total, remaining, userRatio, miyako: applyMiyako, isSelfPay, welfare }),
    [items, total, remaining, userRatio, applyMiyako, isSelfPay, welfare]
  )

  const burdenPct = ratioTenths(userRatio)
  const insurancePct = 10 - burdenPct
  const burdenLabel = `${burdenPct}割`
  const insuranceLabel = `${insurancePct}割`

  /* 明細操作 */
  const updateItem = (id, field, value) =>
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, [field]: value } : it)))
  const removeItem = (id) => setItems((prev) => (prev.length <= 1 ? prev : prev.filter((it) => it.id !== id)))
  const addItem = () => setItems((prev) => [...prev, newItem()])

  /* バリデーション（印刷・PDF・共有・メールで同じ判定を使う） */
  const validation = validateDenpyoForOutput({ staff, customerName, items, total, remaining })
  const errors = validation.errors
  const canPrint = validation.ok

  /* 印刷 */
  const handlePrint = () => {
    setTriedPrint(true)
    if (canPrint) printDoc('portrait')
  }

  /* PDF保存（印刷と同じ帳票レイアウトをそのままA4縦で出力する） */
  async function handleDownloadPdf() {
    setTriedPrint(true)
    if (!canPrint) return
    setPdfBusy(true)
    setShareMsg('')
    try {
      await downloadDenpyoPdf({ customerName, issueDate })
      setShareMsg('PDFを保存しました。')
    } catch (error) {
      setShareMsg(error?.message || 'PDFを保存できませんでした。')
    } finally {
      setPdfBusy(false)
    }
  }

  /* 共有リンク・メール・全削除 */
  function snapshotSales() {
    return {
      serviceType, issueDate, salesOffice, customerName, customerAddress, officeName, careManager,
      customerType, billingType, careLevel, userRatio, remaining,
      items, miyakoChecked, showExTax, staff, isSelfPay, welfare, showDetail, contractor, categories,
      total, totalUserBurden: calc.totalUserBurden,
    }
  }
  function buildLongShareUrl() {
    const payload = encodePayload({ kind: 'uriage', sales: snapshotSales() })
    return `${location.origin}${location.pathname}#/uriage?payload=${payload}`
  }
  async function copyShareLink() {
    setTriedPrint(true)
    if (!canPrint) { setShareMsg('入力に不足または誤りがあるため共有できません。'); return }
    const longUrl = buildLongShareUrl()
    setShareUrl(longUrl)
    const copied = await writeClipboard(longUrl)
    setShareMsg(copied ? '共有URLをクリップボードにコピーしました。' : '共有URLを下に表示しました。')
  }
  /* メール（PDF付き）：伝票の PDF と、件名・本文を入れたメールをワンタッチで作る（ユーザーの依頼 2026-10-27
     「メールでそのまま、PDFかもしくは、Excelの資料送れる機能…添付とメールの文面の作成をワンタッチで」）。
     パソコンは PDF を保存して、メールのソフト（Thunderbird など）で宛先・件名・本文の入った新しいメールを開く（mailto:）。前は .eml（下書き）を保存していたが、
     Edge が「デバイスに問題を起こす可能性があります」と止め、メールにそのまま飛ばなかった（ユーザーの報告 2026-10-28）。スマホ・タブレットは共有メニュー（../lib/mailDraft.js）。
     宛先はマスタ設定（なければメールのソフトで入れる）。入力が全部そろっていなくても作れる（ユーザーの指示「すべて入力しなくても、メールでとばせるようにする」2026-10-28。
     印刷・PDF保存・共有リンクは今までどおり確かめる） */
  async function createMail() {
    setPdfBusy(true)
    setShareMsg('')
    try {
      // 本文には、受け取った人が同じ伝票を開ける長いURLも付ける（メールのソフトに渡せる長さを超えるときは付けない）
      const longUrl = buildLongShareUrl()
      setShareUrl(longUrl)
      const attachment = await denpyoPdfAttachment({ customerName, issueDate })
      const to = addressList(master?.mailTo)
      const cc = addressList(master?.mailCc)
      const subject = `売上伝票発行のご依頼 ${customerName ? `${customerName}様` : ''}`.trim()
      const fields = { customerName, serviceType, issueDate, staff }
      const withUrl = mailBody({ ...fields, url: longUrl })
      const body = mailtoFits({ to, cc, subject, body: withUrl }) ? withUrl : mailBody(fields)
      const how = await sendMailDraft({ to, cc, subject, body, attachment })
      setShareMsg(how === 'mailto' ? 'PDFを保存して、メールを開きました。PDFをメールに添付してください。' : how === 'shared' ? 'メールのアプリに渡しました。' : '')
    } catch (error) {
      setShareMsg(error?.message || 'メールを作成できませんでした。')
    } finally {
      setPdfBusy(false)
    }
  }

  function openMasterSettings() {
    setMasterDraft(createMasterDraft(master))
    setShowMasterSettings(true)
  }

  function saveMasterSettings() {
    setMaster?.((previous) => ({
      ...previous,
      offices: normalizeMasterLines(masterDraft.offices),
      salesPersons: normalizeMasterLines(masterDraft.salesPersons),
      contractors: normalizeMasterLines(masterDraft.contractors),
      mailTo: String(masterDraft.mailTo || '').trim(),
      mailCc: String(masterDraft.mailCc || '').trim(),
    }))
    setShowMasterSettings(false)
    setShareMsg('マスタ設定を保存しました。')
  }

  function clearAll() {
    if (!window.confirm('入力内容をすべて削除します。よろしいですか？')) return
    setServiceType('housing')
    setIssueDate(today)
    setCustomerName('')
    setCustomerAddress('')
    setOfficeName('')
    setCareManager('')
    setCustomerType('new')
    setBillingType('receipt')
    setCareLevel('支援１')
    setUserRatio(0.1)
    setRemaining('')
    setItems([newItem()])
    setMiyakoChecked(false)
    setShowExTax(false)
    setTriedPrint(false)
    setIsSelfPay(false)
    setWelfare(false)
    setShowDetail(false)
    setContractor('')
    setContractorManual(false)
    setCategories([])
    setShareUrl('')
    // 営業所はマスタ固定のため空白化しない
    setShareMsg('入力内容を削除しました。')
  }

  /* 計算結果行。利用者負担額（1割など）・保険者負担額（9割など）の行も黄色くしない（項目名・税込はほかの行と同じ色）：
     ユーザーの指示「1割の税込の部分は黄色くしなくてもよい」、9割の行も「やめます」2026-10-28 */
  const resultRows = [
    ['総合計（税込）', calc.total],
    ...(hasCost ? [['仕切り合計（税込）', totalCost]] : []),
    ['保険対象金額', calc.insuranceCovered],
    ...(calc.excess > 0 ? [['超過分（実費）', calc.excess]] : []),
    // 生活保護は自己負担を出さず、負担割合の分（calc.aid）を出す。名前は「介護扶助」と書かず、ふだんと同じ「対象内利用者負担額」に（生活保護）を付ける
    // （ユーザーの指示「生活保護のときは、介護扶助という文言は不要」2026-10-28）
    welfare
      ? [`対象内利用者負担額（生活保護・${burdenLabel}・切り上げ）`, calc.aid]
      : [`対象内利用者負担額（${burdenLabel}・切り上げ）`, calc.userBurden],
    [`保険者負担額（${insuranceLabel}・切り下げ）`, calc.insurerBurden],
  ]

  const staffOptions = staffList.filter((n) => (n || '').trim())
  const contractorOptions = contractorList.filter((n) => (n || '').trim())
  // 施工業者のリスト：打った名前を足す（同じ名前は1つ）・消す前に確かめる
  const rememberContractor = (name) => {
    const n = String(name || '').trim()
    if (!n || !setMaster) return
    setMaster((prev) => ((prev.contractors || []).includes(n) ? prev : { ...prev, contractors: [...(prev.contractors || []), n] }))
  }
  const removeContractor = (name) => {
    if (!setMaster || !window.confirm(`「${name}」を施工業者のリストから消しますか？`)) return
    setMaster((prev) => ({ ...prev, contractors: (prev.contractors || []).filter((n) => n !== name) }))
  }

  /* ── 画面 ─────────────────────────────────── */
  return (
    <>
    {showMasterSettings && (
      <MasterSettingsPanel
        draft={masterDraft}
        onChange={setMasterDraft}
        onCancel={() => setShowMasterSettings(false)}
        onSave={saveMasterSettings}
      />
    )}
    <div className="uriage-app-shell print:hidden">
      {/* アクションバー */}
      <header className="uriage-hero text-white">
        <div className="max-w-[1500px] mx-auto px-4 py-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          {/* 業務アプリポータルへ戻るボタンは左上・題名の左（全アプリ共通の形 .taiyo-portal-back＝index.html の style。ユーザーの指示「太陽ポータルに戻るボタンは左上に設置。
              太陽ポータル全アプリ共通にする。色や大きさも含めて統一する」2026-10-28。前は右上の白い枠の字） */}
          <a href="https://akamar08taiyo-bot.github.io/taiyo-portal/" className="taiyo-portal-back">
            ← 業務アプリポータルへ戻る
          </a>
          <div className="flex items-center gap-3 min-w-0">
            <div className="uriage-brand-mark h-9 w-9 shrink-0 rounded-lg grid place-items-center text-lg font-bold">太</div>
            <div className="min-w-0">
              <h1 className="text-base md:text-lg font-bold leading-tight">売上伝票発行依頼書（住宅改修・特定福祉用具購入）</h1>
              <p className="text-[11px] text-green-100">太陽シルバーサービス</p>
            </div>
          </div>
        </div>
      </header>
      <div className="max-w-[1500px] mx-auto px-4 pt-4">
        {bridge && bridge.enabled && (
          <div className="mb-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm font-bold text-amber-800">
            販売受注簿の特例入力から自動転記されています（受注簿タブ側で編集できます）
          </div>
        )}
        {/* 上の段は 印刷・保存・メール・設定 だけ（ユーザーの指示「上のタブは、印刷、保存、メール、見積もり作成、設定のみにする」2026-10-28。
            見積もり作成はこのアプリにない）。保存は PDF、メールは PDF 付き。色は申請書・見積書作成の Btn と同じ（印刷＝薄い水色・保存＝薄い青・ほかは白）。
            共有リンク・空白の状態に戻すは、下の「🖨 印刷」の下に移した */}
        <div className="bg-white rounded-xl shadow-sm border border-emerald-200 px-3 py-2 flex flex-wrap items-center gap-2" role="group" aria-label="操作">
          <button type="button" onClick={handlePrint} className={`${topBtn} bg-sky-50 border-sky-300 text-sky-800 hover:bg-sky-100`}>🖨 印刷</button>
          <button type="button" onClick={handleDownloadPdf} disabled={pdfBusy} title="PDFで保存" className={`${topBtn} bg-blue-50 border-blue-200 text-blue-800 hover:bg-blue-100`}>{pdfBusy ? 'PDF作成中…' : '💾 保存'}</button>
          <button type="button" onClick={createMail} disabled={pdfBusy} title="PDFを付けてメール" className={`${topBtn} bg-white border-slate-300 text-slate-700 hover:bg-slate-50`}>✉ メール</button>
          <button type="button" onClick={openMasterSettings} className={`${topBtn} bg-white border-slate-300 text-slate-700 hover:bg-slate-50`}>⚙ 設定</button>
          <div className="ml-auto text-sm font-bold text-slate-500">{shareMsg}</div>
        </div>
        {shareUrl && (
          <div className="mt-2 share-box">
            <span className="text-sm font-bold text-[#14532d]">共有URL</span>
            <a className="truncate text-sm font-bold text-emerald-900 underline" href={shareUrl}>{shareUrl}</a>
            <button
              className="toggle-button min-h-[40px] px-4 py-1 text-base"
              onClick={async () => {
                const ok = await writeClipboard(shareUrl)
                setShareMsg(ok ? '共有URLをコピーしました。' : '共有URLを表示しています。')
              }}
              type="button"
            >コピー</button>
          </div>
        )}
      </div>

      {/* メインコンテンツ */}
      <main className="max-w-[1500px] mx-auto px-4 py-3 grid gap-4 lg:grid-cols-2">
        {/* ── 左カラム ───────────────────────── */}
        <div className="space-y-3">
          {/* サービス区分 */}
          <div className={card}>
            <p className={sectionTitle}>サービス区分</p>
            <OptionRow
              label=""
              options={[
                { value: 'housing', label: '住宅改修' },
                { value: 'specific', label: '特定福祉用具' },
              ]}
              value={serviceType}
              onChange={changeServiceType}
              cols="grid-cols-2"
            />
            {serviceType === 'specific' && (
              <div className="mt-3">
                <label className={fieldLabel}>種目（複数選択可）</label>
                <div className="grid grid-cols-2 md:grid-cols-3 gap-1.5">
                  {SPECIFIC_CATEGORIES.map((c) => {
                    const active = categories.includes(c)
                    return (
                      <label
                        key={c}
                        className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-base font-bold cursor-pointer transition ${
                          active
                          ? 'bg-emerald-50 text-[#14532d] border-emerald-500 shadow-sm'
                          : 'bg-white text-slate-700 border-slate-200 hover:bg-emerald-50 hover:border-emerald-200'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={active}
                          onChange={() => toggleCategory(c)}
                          className="w-5 h-5 accent-emerald-700"
                        />
                        <span>{c}</span>
                      </label>
                    )
                  })}
                </div>
              </div>
            )}
          </div>

          {/* 基本情報 */}
          <div className={card}>
            <p className={sectionTitle}>基本情報</p>
            <div className="space-y-2">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div>
                  <label className={fieldLabel}>施工（納品予定日）</label>
                  <input
                    type="date"
                    value={issueDate}
                    onChange={(e) => setIssueDate(e.target.value)}
                    className={baseInput}
                  />
                </div>
                <div>
                  <label className={fieldLabel} htmlFor="sales-office">営業所</label>
                  <select
                    id="sales-office"
                    value={salesOffice}
                    onChange={(e) => setSalesOffice(e.target.value)}
                    className={baseInput}
                  >
                    <option value="">営業所を選択してください</option>
                    {selectableOffices.map((n) => (
                      <option key={n} value={n}>{n}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={fieldLabel}>担当者 <span className="text-red-400">*</span></label>
                  <input
                    type="text"
                    list="uriage-staff-list"
                    value={staff}
                    onChange={(e) => setStaff(e.target.value)}
                    className={`${baseInput} ${triedPrint && !staff ? 'border-red-400 ring-2 ring-red-100' : ''}`}
                    placeholder="担当者名を入力"
                  />
                  <datalist id="uriage-staff-list">
                    {staffOptions.map((n) => (
                      <option key={n} value={n}>{n}</option>
                    ))}
                  </datalist>
                </div>
              </div>
              <div>
                <label className={fieldLabel}>
                  顧客名 <span className="text-red-400">*</span>
                </label>
                <input
                  type="text"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  className={`${baseInput} ${triedPrint && !customerName.trim() ? 'border-red-400 ring-2 ring-red-100' : ''}`}
                  placeholder="例: 山田太郎"
                />
              </div>
              <div>
                <label className={fieldLabel}>住所</label>
                <input
                  type="text"
                  value={customerAddress}
                  onChange={(e) => setCustomerAddress(e.target.value)}
                  className={baseInput}
                  placeholder="例: 福岡県行橋市..."
                />
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <label className={fieldLabel}>居宅名</label>
                  <input
                    type="text"
                    value={officeName}
                    onChange={(e) => setOfficeName(e.target.value)}
                    className={baseInput}
                    placeholder="居宅事業所名"
                  />
                </div>
                <div>
                  <label className={fieldLabel}>担当ケアマネージャー</label>
                  <input
                    type="text"
                    value={careManager}
                    onChange={(e) => setCareManager(e.target.value)}
                    className={baseInput}
                    placeholder="ケアマネ名"
                  />
                </div>
              </div>
              {/* 施工業者（住宅改修のみ） */}
              {serviceType === 'housing' && (
                <div>
                  <label className={fieldLabel}>施工業者</label>
                  <ContractorField
                    value={contractor}
                    onChange={setContractor}
                    options={contractorOptions}
                    onRemember={rememberContractor}
                    onRemove={removeContractor}
                    placeholder={contractorOptions.length ? '入力 / 候補から選択' : '施工業者名を入力'}
                  />
                </div>
              )}
            </div>
          </div>

          {/* 属性 */}
          <div className={card}>
            <p className={sectionTitle}>属性</p>
            <div className="space-y-2">
              <OptionRow
                label="顧客区分"
                options={[
                  { value: 'new', label: '新規' },
                  { value: 'existing', label: '既存' },
                ]}
                value={customerType}
                onChange={setCustomerType}
                cols="grid-cols-2"
              />
              <OptionRow
                label="請求区分"
                options={[
                  { value: 'receipt', label: '受領委任払い' },
                  { value: 'reimbursement', label: '償還払い' },
                ]}
                value={billingType}
                onChange={setBillingType}
                cols="grid-cols-2"
              />
              <OptionRow
                label="介護度"
                options={CARE_LEVELS}
                value={careLevel}
                onChange={setCareLevel}
                cols="grid-cols-4 sm:grid-cols-7"
              />
              <OptionRow
                label="負担割合"
                options={[
                  { value: 0.1, label: '1割' },
                  { value: 0.2, label: '2割' },
                  { value: 0.3, label: '3割' },
                ]}
                value={userRatio}
                onChange={setUserRatio}
                cols="grid-cols-3"
              />
              <div className="flex items-center gap-2 pt-1">
                <input
                  type="checkbox"
                  id="selfpay"
                  checked={isSelfPay}
                  onChange={(e) => setIsSelfPay(e.target.checked)}
                  className="w-5 h-5 rounded accent-emerald-700"
                />
                <label htmlFor="selfpay" className="text-base font-bold text-slate-600">全額自費</label>
                <input
                  type="checkbox"
                  id="welfare"
                  checked={welfare}
                  onChange={(e) => setWelfare(e.target.checked)}
                  className="ml-5 w-5 h-5 rounded accent-emerald-700"
                />
                <label htmlFor="welfare" className="text-base font-bold text-slate-600">生活保護</label>
              </div>
            </div>
          </div>

          {/* 介護保険残高（任意・超過しそうな時のみ） */}
          <div className="bg-white rounded-xl shadow-sm border border-emerald-200 p-4">
            <div className="flex items-center justify-between mb-1">
              <p className="text-base font-bold text-slate-700">介護保険残高</p>
              <span className="text-sm font-bold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded">任意</span>
            </div>
            <p className="text-sm text-slate-500 mb-2 leading-snug">
              ※ 支給限度額を<strong className="text-slate-700">超過しそうな場合のみ</strong>入力してください。通常は未入力でOK。
            </p>
            <div className="relative">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-xl font-bold text-slate-500">¥</span>
              <input
                type="number"
                min="0"
                step="1"
                // 0 のときも「0」と出す（前は空欄に見えるのに、計算は残高 0 円になっていた）
                value={remainingInputValue(remaining)}
                // 未入力（空欄）と 0 は区別する。値が入る場合は非負の整数だけを状態へ入れる。
                onChange={(e) => setRemaining(e.target.value === '' ? '' : parseYen(e.target.value))}
                placeholder="超過しそうな時のみ入力"
                className="w-full h-12 rounded-2xl border border-slate-200 bg-slate-50/80 pl-9 pr-3 text-right text-2xl font-bold tracking-tight text-slate-800 placeholder:text-lg placeholder:font-bold focus:bg-white focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100 outline-none transition [-moz-appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
              />
            </div>
          </div>
        </div>

        {/* ── 右カラム ───────────────────────── */}
        <div className="space-y-3">
          {/* 明細 */}
          <div className={card}>
            <div className="flex items-center justify-between mb-2">
              <p className={`${sectionTitle} mb-0`}>明細<span className="ml-1.5 font-bold text-sm text-emerald-700">（税込金額で入力）</span></p>
              {serviceType === 'specific' && (
                <label className="flex items-center gap-1.5 text-sm font-bold text-slate-500 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={showDetail}
                    onChange={(e) => setShowDetail(e.target.checked)}
                    className="w-5 h-5 rounded accent-emerald-700"
                  />
                  商品名も表示
                </label>
              )}
            </div>
            <div className="space-y-2">
              {items.map((item, i) => (
                <div key={item.id} className="space-y-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-base font-bold text-slate-400 w-6 text-right">{i + 1}</span>
                    {hasCost ? (
                      <div className="flex-1 grid grid-cols-2 gap-1.5">
                        <MoneyInput
                          value={item.amount}
                          onChange={(v) => updateItem(item.id, 'amount', v)}
                          placeholder="金額(税込)"
                        />
                        <MoneyInput
                          value={item.cost}
                          onChange={(v) => updateItem(item.id, 'cost', v)}
                          placeholder="仕切り(税込)"
                        />
                      </div>
                    ) : (
                      <div className="w-48">
                        <MoneyInput
                          value={item.amount}
                          onChange={(v) => updateItem(item.id, 'amount', v)}
                          placeholder="金額(税込)"
                        />
                      </div>
                    )}
                    {items.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeItem(item.id)}
                        className="h-11 w-11 rounded-lg text-xl text-red-400 hover:bg-red-50 transition flex-shrink-0"
                      >
                        ×
                      </button>
                    )}
                  </div>
                  {/* 商品詳細（特定福祉用具のみ）：カラーは常時表示、商品名はトグルON時のみ */}
                  {serviceType === 'specific' && (
                    <div className={`ml-8 grid gap-1.5 ${showDetail ? 'grid-cols-[3fr_1fr]' : 'grid-cols-1 max-w-[200px]'}`}>
                      {showDetail && (
                        <input
                          type="text"
                          value={item.productName}
                          onChange={(e) => updateItem(item.id, 'productName', e.target.value)}
                          placeholder="商品名"
                          className={`${inputCore} h-10 text-base`}
                        />
                      )}
                      <input
                        type="text"
                        value={item.color}
                        onChange={(e) => updateItem(item.id, 'color', e.target.value)}
                        placeholder="カラー"
                        className={`${inputCore} h-10 text-base`}
                      />
                    </div>
                  )}
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={addItem}
              className="mt-3 text-base font-bold text-emerald-700 hover:text-[#14532d]"
            >
              ＋ 明細追加
            </button>

            {/* 個別切り上げチェック */}
            {canMiyako && (
              <div className="mt-2 flex items-center gap-2 p-2 bg-amber-50 rounded-lg">
                <input
                  type="checkbox"
                  id="miyako"
                  checked={miyakoChecked}
                  onChange={(e) => setMiyakoChecked(e.target.checked)}
                  className="w-5 h-5 rounded accent-emerald-700"
                />
                <label htmlFor="miyako" className="text-sm font-bold text-amber-700">
                  個別切り上げ（各明細ごとに利用者負担を切り上げ）
                </label>
              </div>
            )}
          </div>

          {/* 仕切り合計（住宅改修のみ）。仕切りを入れるまでは出さない（申請書・見積書作成からは仕切りを入れないので、
              「利益率 100.0%」と出て紛らわしい。ユーザーの指示「ここは自動で入れない」2026-11-12） */}
          {hasCost && total > 0 && totalCost > 0 && (
            <div className={card}>
              <p className={sectionTitle}>仕切り・利益</p>
              <div className="grid grid-cols-3 gap-2 text-center">
                <div>
                  <p className="text-sm text-slate-500">仕切り合計</p>
                  <p className="text-xl font-bold text-slate-700">{fmt(totalCost)}</p>
                </div>
                <div>
                  <p className="text-sm text-slate-500">利益金額</p>
                  <p className="text-xl font-bold text-slate-700">{fmt(profit)}</p>
                </div>
                <div>
                  <p className="text-sm text-slate-500">利益率</p>
                  <p className="text-xl font-bold text-slate-700">{profitRate}%</p>
                </div>
              </div>
            </div>
          )}

          {/* 計算結果 */}
          <div className={card}>
            <div className="flex items-center justify-between mb-2">
              <p className={`${sectionTitle} mb-0`}>計算結果</p>
              <label className="flex items-center gap-1.5 text-sm font-bold text-slate-500 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showExTax}
                  onChange={(e) => setShowExTax(e.target.checked)}
                  className="w-5 h-5 rounded accent-emerald-700"
                />
                税抜表示
              </label>
            </div>
            <table className="w-full text-lg">
              {showExTax && (
                <thead>
                  <tr className="text-sm text-slate-500">
                    <th className="text-left font-normal pb-1">項目</th>
                    <th className="text-right font-normal pb-1 w-32">税込</th>
                    <th className="text-right font-normal pb-1 w-32">税抜</th>
                  </tr>
                </thead>
              )}
              <tbody>
                {resultRows.map(([label, val]) => (
                  <tr key={label} className="border-t border-slate-100">
                    <td className="py-2 text-base text-slate-600">{label}</td>
                    <td className="py-2 text-right font-bold text-slate-800 w-32">{fmt(val)}</td>
                    {showExTax && (
                      <td className="py-2 text-right text-slate-500 w-32">{fmt(exTax(val))}</td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* 合計パネル */}
          <div className="bg-emerald-50 border border-emerald-300 text-[#14532d] rounded-xl p-5 shadow-sm">
            <div className="flex items-center justify-between">
              <span className="text-xl font-bold">ご利用者お支払い合計</span>
              <span className="text-4xl font-bold">{fmt(calc.totalUserBurden)}</span>
            </div>
            {showExTax && (
              <div className="flex items-center justify-between mt-1">
                <span className="text-base text-emerald-800">税抜</span>
                <span className="text-xl font-bold text-emerald-800">{fmt(exTax(calc.totalUserBurden))}</span>
              </div>
            )}
          </div>

          {/* エラー表示 & 印刷ボタン */}
          {triedPrint && !canPrint && (
            <p className="text-base font-bold text-red-500" role="alert">出力できません: {errors.join('、')}</p>
          )}
          <button
            type="button"
            onClick={handlePrint}
            className="w-full h-14 bg-sky-50 hover:bg-sky-100 border border-sky-300 text-sky-800 text-xl font-bold rounded-xl shadow-sm transition"
          >
            🖨 印刷
          </button>
          {/* 上の段から移したもの（上の段は 印刷・保存・メール・設定 だけにした 2026-10-28） */}
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" onClick={copyShareLink} className={`${toolBtn} bg-white border-slate-300 text-slate-700 hover:bg-slate-50`}>共有リンク</button>
            <button type="button" onClick={clearAll} className={`${toolBtn} bg-white border-slate-300 text-slate-700 hover:bg-slate-50`}>空白の状態に戻す</button>
          </div>
        </div>
      </main>
    </div>

    {/* ── 印刷シート（親の外） ──────────────────── */}
    <div className="uriage-print hidden print:block p-0 text-[13px] leading-[1.5]">
      {/* 印刷ヘッダー */}
      <div className="text-center mb-4">
        <p className="text-xs text-slate-500">{salesOffice}</p>
        <h1 className="text-base font-bold mt-1">売上伝票発行依頼書（住宅改修・特定福祉用具購入）</h1>
      </div>

      {/* 基本情報テーブル */}
      <table className="w-full table-fixed border-collapse border border-slate-500 mb-3">
        <colgroup>
          <col style={{ width: '18%' }} />
          <col style={{ width: '32%' }} />
          <col style={{ width: '18%' }} />
          <col style={{ width: '32%' }} />
        </colgroup>
        <tbody>
          <tr>
            <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>サービス区分</th>
            <td className="border border-slate-500 px-2 py-1">
              {serviceType === 'housing' ? '住宅改修' : '特定福祉用具'}
            </td>
            <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>施工（納品予定日）</th>
            <td className="border border-slate-500 px-2 py-1">{issueDate}</td>
          </tr>
          {serviceType === 'specific' && (
            <tr>
              <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>種目</th>
              <td className="border border-slate-500 px-2 py-1" colSpan={3}>{categories.join('、')}</td>
            </tr>
          )}
          <tr>
            <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>担当者</th>
            <td className="border border-slate-500 px-2 py-1">{staff}</td>
            <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>顧客区分</th>
            <td className="border border-slate-500 px-2 py-1">{customerType === 'new' ? '新規' : '既存'}</td>
          </tr>
          <tr>
            <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>顧客名</th>
            <td className="border border-slate-500 px-2 py-1" colSpan={3}>{customerName}</td>
          </tr>
          <tr>
            <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>住所</th>
            <td className="border border-slate-500 px-2 py-1" colSpan={3}>{customerAddress}</td>
          </tr>
          <tr>
            <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>居宅名</th>
            <td className="border border-slate-500 px-2 py-1">{officeName}</td>
            <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>担当ケアマネージャー</th>
            <td className="border border-slate-500 px-2 py-1">{careManager}</td>
          </tr>
          {serviceType === 'housing' && (
            <tr>
              <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>施工業者</th>
              <td className="border border-slate-500 px-2 py-1" colSpan={3}>{contractor}</td>
            </tr>
          )}
          <tr>
            <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>請求区分</th>
            <td className="border border-slate-500 px-2 py-1">
              {billingType === 'receipt' ? '受領委任払い' : '償還払い'}
            </td>
            <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>介護度</th>
            <td className="border border-slate-500 px-2 py-1">{careLevel}</td>
          </tr>
          <tr>
            <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>負担割合</th>
            <td className="border border-slate-500 px-2 py-1">{burdenLabel}{welfare ? '（生活保護）' : ''}</td>
            <th className="border border-slate-500 px-1.5 py-1 text-left text-[10px] leading-tight" style={{ background: PRINT_LABEL_BG }}>介護保険残額</th>
            <td className="border border-slate-500 px-2 py-1">{remaining === '' || remaining === null || remaining === undefined ? '—（超過なし）' : fmt(remaining)}</td>
          </tr>
        </tbody>
      </table>

      {/* 明細テーブル */}
      <table className="w-full table-fixed border-collapse border border-slate-500 mb-3">
        <colgroup>
          <col style={{ width: '6%' }} />
          {showPrintProductName && <col style={{ width: '28%' }} />}
          {showPrintColor && <col style={{ width: '14%' }} />}
          <col />
          {showExTax && <col />}
          {hasCost && <col />}
          {hasCost && showExTax && <col />}
        </colgroup>
        <thead>
          <tr style={{ background: PRINT_HEAD_BG }}>
            <th className="border border-slate-500 px-1.5 py-1 text-center">No</th>
            {showPrintProductName && <th className="border border-slate-500 px-1.5 py-1 text-left">商品名</th>}
            {showPrintColor && <th className="border border-slate-500 px-1.5 py-1 text-left">カラー</th>}
            <th className="border border-slate-500 px-1.5 py-1 text-right">{hasCost ? '工事合計金額(税込)' : '金額(税込)'}</th>
            {showExTax && <th className="border border-slate-500 px-1.5 py-1 text-right" style={{ background: PRINT_EXTAX_BG }}>{hasCost ? '工事合計金額(税抜)' : '金額(税抜)'}</th>}
            {hasCost && <th className="border border-slate-500 px-1.5 py-1 text-right">工事金額仕切り(税込)</th>}
            {hasCost && showExTax && <th className="border border-slate-500 px-1.5 py-1 text-right" style={{ background: PRINT_EXTAX_BG }}>工事金額仕切り(税抜)</th>}
          </tr>
        </thead>
        <tbody>
          {items.filter((it) => it.amount > 0).map((item, i) => (
            <tr key={item.id}>
              <td className="border border-slate-500 px-1.5 py-1 text-center align-top">{i + 1}</td>
              {showPrintProductName && (
                <td className="border border-slate-500 px-1.5 py-1 align-top break-words">{item.productName}</td>
              )}
              {showPrintColor && (
                <td className="border border-slate-500 px-1.5 py-1 align-top break-words">{item.color}</td>
              )}
              <td className="border border-slate-500 px-1.5 py-1 text-right align-top">{fmt(item.amount)}</td>
              {showExTax && (
                <td className="border border-slate-500 px-1.5 py-1 text-right align-top" style={{ background: PRINT_EXTAX_BG }}>{fmt(exTax(item.amount))}</td>
              )}
              {hasCost && (
                <td className="border border-slate-500 px-1.5 py-1 text-right align-top">{fmt(item.cost)}</td>
              )}
              {hasCost && showExTax && (
                <td className="border border-slate-500 px-1.5 py-1 text-right align-top" style={{ background: PRINT_EXTAX_BG }}>{fmt(exTax(item.cost))}</td>
              )}
            </tr>
          ))}
        </tbody>
      </table>

      {/* 仕切り合計（住宅改修のみ）— 利益金額/利益率はハイライト */}
      {hasCost && total > 0 && (
        <div
          className="mb-3 px-2 py-1.5 text-xs inline-block font-bold"
          style={{ background: '#fff3a8', border: '1.2px solid #000' }}
        >
          <span className="mr-4">仕切り合計: {fmt(totalCost)}</span>
          <span className="mr-4">利益金額: {fmt(profit)}</span>
          <span>利益率: {profitRate}%</span>
        </div>
      )}

      {/* 個別切り上げ表示 */}
      {applyMiyako && (
        <p className="text-xs text-slate-600 mb-2">※ 個別切り上げ適用</p>
      )}

      {/* 計算結果テーブル */}
      <table className="w-full table-fixed border-collapse border border-slate-500 mb-3">
        <colgroup>
          <col />
          <col style={{ width: '25%' }} />
          {showExTax && <col style={{ width: '25%' }} />}
        </colgroup>
        <thead>
          <tr style={{ background: PRINT_HEAD_BG }}>
            <th className="border border-slate-500 px-2 py-1 text-left">項目</th>
            <th className="border border-slate-500 px-2 py-1 text-right">税込</th>
            {showExTax && <th className="border border-slate-500 px-2 py-1 text-right" style={{ background: PRINT_EXTAX_BG }}>税抜</th>}
          </tr>
        </thead>
        <tbody>
          {resultRows.map(([label, val]) => (
            <tr key={label}>
              <td className="border border-slate-500 px-2 py-1" style={{ background: PRINT_LABEL_BG }}>{label}</td>
              <td className="border border-slate-500 px-2 py-1 text-right">{fmt(val)}</td>
              {showExTax && (
                <td className="border border-slate-500 px-2 py-1 text-right" style={{ background: PRINT_EXTAX_BG }}>{fmt(exTax(val))}</td>
              )}
            </tr>
          ))}
          {/* ご利用者お支払い合計は税込・税抜とも最も目立つ色で強調する */}
          <tr className="border border-slate-500 font-bold">
            <td className="border border-slate-500 px-2 py-1" style={{ background: PRINT_TOTAL_BG }}>ご利用者お支払い合計</td>
            <td className="border border-slate-500 px-2 py-1 text-right" style={{ background: PRINT_TOTAL_BG }}>{fmt(calc.totalUserBurden)}<span className="ml-1 text-[9px] font-normal">(税込)</span></td>
            {showExTax && (
              <td className="border border-slate-500 px-2 py-1 text-right" style={{ background: PRINT_TOTAL_BG }}>{fmt(exTax(calc.totalUserBurden))}<span className="ml-1 text-[9px] font-normal">(税抜)</span></td>
            )}
          </tr>
        </tbody>
      </table>
    </div>
    </>
  )
}
