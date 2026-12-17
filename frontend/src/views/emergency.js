import { registerPlugin } from '@capacitor/core'
import { isNative } from '../api.js'
import { $, modal } from '../ui.js'
import '../styles/emergency.css'

const EmergencyDial = registerPlugin('EmergencyDial')

const guidance = `
  <section class="emergency-actions" aria-labelledby="emergency-first">
    <h2 id="emergency-first">先到安全處，再求援</h2>
    <p>有人受傷、意識不清或起火，先打 119，再打 110，或請旁人同步報警。確認無人受傷可直接打 110。</p>
    <div class="emergency-calls">
      <a class="emergency-call rescue" href="tel:119"><strong><svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M6 2H4a2 2 0 0 0-2 2c0 9.9 8.1 18 18 18a2 2 0 0 0 2-2v-3a2 2 0 0 0-1.6-2l-4-1a2 2 0 0 0-2 .6l-1.6 1.7a16 16 0 0 1-5.1-5.1l1.7-1.6a2 2 0 0 0 .6-2l-1-4A2 2 0 0 0 7 2Z"/></svg>119</strong>消防救護</a>
      <a class="emergency-call police" href="tel:110"><strong><svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M6 2H4a2 2 0 0 0-2 2c0 9.9 8.1 18 18 18a2 2 0 0 0 2-2v-3a2 2 0 0 0-1.6-2l-4-1a2 2 0 0 0-2 .6l-1.6 1.7a16 16 0 0 1-5.1-5.1l1.7-1.6a2 2 0 0 0 .6-2l-1-4A2 2 0 0 0 7 2Z"/></svg>110</strong>警察報案</a>
    </div>
    <p class="emergency-note">點選號碼後，由你確認撥打</p>
    <p class="emergency-error" data-dial-error role="status" hidden></p>
  </section>
  <section class="emergency-report">
    <h2>報案時可以這樣說</h2>
    <blockquote>我在＿＿路口，這裡發生車禍。<br>有＿＿人受傷，現場＿＿。</blockquote>
    <p>可用門牌或地標說明位置。國道請說編號、方向和里程。告知是否有人受困或起火，留下電話，依接線員指示行動。</p>
  </section>
  <section class="emergency-steps">
    <h2>現場怎麼做</h2>
    <article>
      <h3>先警示來車</h3>
      <p>停車、開啟警示燈。事故在車道或路肩時，確認安全後，在後方來車方向放警示牌。一般道路也需要。</p>
      <details class="warning-distance">
        <summary>警示牌要放多遠？</summary>
        <dl>
          <dt>高速公路</dt><dd>100 公尺</dd>
          <dt>快速道路或速限超過 60</dt><dd>80 公尺</dd>
          <dt>一般道路速限超過 50 至 60</dt><dd>50 公尺</dd>
          <dt>一般道路速限 50 以下</dt><dd>30 公尺</dd>
          <dt>壅塞或車速低於 10</dt><dd>5 公尺</dd>
        </dl>
        <p>速限與車速單位為公里／小時。事故排除後記得撤除警示牌。</p>
      </details>
      <p>不要冒險走進車流。國道上先撤到護欄外等安全處，無法安全設牌時請警方協助。</p>
    </article>
    <article>
      <h3>先看有沒有人受傷</h3>
      <h4>有人受傷或傷勢不明</h4>
      <p>勿任意搬動傷者或車輛，依 119 和警方指示處理。有人受傷時，須各方都同意移車，並先標繪車位及現場痕跡。</p>
      <h4>無人傷亡且車輛能行駛</h4>
      <p>先標繪車位與痕跡，也可拍照或錄影記錄。完成後儘快移至不妨礙交通的安全處，留在附近等警方。</p>
      <div class="evidence-tips"><b>遠拍全景</b>路口、車道標線、各車相對位置<br><b>近拍細節</b>車牌、撞擊處、刮痕與散落物</div>
    </article>
    <article>
      <h3>拿聯單、通知保險</h3>
      <p>向警方領取「道路交通事故當事人登記聯單」，確認承辦單位與電話。儘快通知保險公司，確認保障、申請期限與應備文件。</p>
      <p>備份行車記錄器影像，保留維修估價單、診斷證明和收據。</p>
    </article>
  </section>
  <section class="accident-next">
    <h2>事故後，如何釐清責任？</h2>
    <div class="claim-timeline">
      <article><span>事故 7 日後</span><h3>申請現場圖與照片</h3>
        <p>向處理事故的警察機關申請，核對車位、行進方向與路口標線。</p></article>
      <article><span>事故 30 日後</span><h3>申請初判表</h3>
        <p>「道路交通事故初步分析研判表」列出警方初步研判的肇事原因，不能直接據此認定最終賠償比例。</p></article>
      <article><span>自事故日起 6 個月內</span><h3>仍有爭議，可申請行車事故鑑定</h3>
        <p>經警方處理的案件，可向事故發生地的鑑定會申請。期限從事故當天起算。已進入偵查或審判時，請向檢察官或法院聲請囑託鑑定。</p></article>
      <p>警方到場處理且有人傷亡，可線上申請事故資料。僅有財損請洽承辦警察機關。</p>
      <a class="btn btn-gray btn-block" href="https://tm2.npa.gov.tw/NM105-505ClientRWD2/TM01A01Q_01.jsp" target="_blank" rel="noopener noreferrer">向警政署申請事故資料 ↗</a>
    </div>
  </section>
  <footer class="emergency-footer">
    <details>
      <summary>事故後續協助</summary>
      <p>在警方或醫療人員確認情況後，如有更詳細服務需求，可自行查閱。</p>
      <a class="btn btn-gray btn-block" href="https://www.wonann.com.tw/" target="_blank" rel="noopener noreferrer">萬安生命官方網站 ↗</a>
    </details>
  </footer>`

export function openEmergency() {
  const panel = modal({ title: '緊急救援', left: '關閉', content: guidance })
  panel.body.classList.add('emergency-guide')
  panel.el.setAttribute('aria-modal', 'true')
  $('[data-close]', panel.el).focus()
  if (!isNative()) return

  // 讓外部網站由 Android 的瀏覽器開啟，保留 App 內的救援頁。
  for (const link of panel.body.querySelectorAll('a[target="_blank"]')) link.removeAttribute('target')
  panel.body.addEventListener('click', async (event) => {
    const link = event.target.closest('.emergency-call')
    if (!link) return
    event.preventDefault()
    const number = link.getAttribute('href').slice(4)
    const status = $('[data-dial-error]', panel.body)
    status.hidden = true
    try {
      await EmergencyDial.openDialer({ number })
    } catch {
      status.textContent = `無法開啟撥號畫面，請使用電話 App 輸入 ${number}。`
      status.hidden = false
    }
  })
}
