import { registerPlugin } from '@capacitor/core'
import { isNative } from '../api.js'
import { $, modal } from '../ui.js'
import '../styles/emergency.css'

const EmergencyDial = registerPlugin('EmergencyDial')

const guidance = `
  <section class="emergency-actions" aria-labelledby="emergency-first">
    <h2 id="emergency-first">先到安全處</h2>
    <p>有人受傷、意識不清或起火，先打 119。</p>
    <div class="emergency-calls">
      <a class="emergency-call rescue" href="tel:119"><strong>119</strong><span>消防／救護</span></a>
      <a class="emergency-call police" href="tel:110"><strong>110</strong><span>警察報案</span></a>
    </div>
    <p class="emergency-note">請旁人協助報警。確認無人受傷時，直接打 110。點選號碼後由你確認撥打。</p>
    <p class="emergency-error" data-dial-error role="status" hidden></p>
  </section>

  <section class="emergency-card emergency-report">
    <h2>報案時先說地點</h2>
    <p>說出路口、門牌或地標。在國道可報編號、行車方向和里程。</p>
    <p>再說傷者人數、有無受困或起火，留下聯絡電話。接著依接線員指示行動。</p>
  </section>

  <section class="emergency-steps">
    <h2>現場怎麼做</h2>
    <div class="emergency-card">
      <div class="emergency-step">
        <h3>先避免二次事故</h3>
        <p>若你是駕駛，先停車、開警示燈。在安全情況下設立警示標誌。目擊者可在安全處協助通報，並向警方說明所見。</p>
      </div>
      <div class="emergency-step">
        <h3>有人受傷或傷勢不明</h3>
        <p>勿任意搬動傷者、移動車輛或跡證。先依 119 和警方指示處理。</p>
      </div>
      <div class="emergency-step">
        <h3>確認無人傷亡，且車輛可行駛</h3>
        <p>安全時先拍照或錄影，記下車輛原位、標線和碰撞痕跡，再移至不妨礙交通的安全處。</p>
      </div>
      <div class="emergency-step">
        <h3>聯絡保險與家人</h3>
        <p>安全後，依保單聯絡保險公司。留存照片、行車記錄器影像與事故登記聯單。就醫後保存診斷證明及收據。</p>
      </div>
    </div>
  </section>

  <footer class="emergency-footer">
    <p>台灣事故處理指引</p>
    <ul>
      <li><a href="https://www.gov.tw/News_Content_26_849758" target="_blank" rel="noopener noreferrer">我的 E 政府｜交通事故處理流程</a></li>
      <li><a href="https://law.moj.gov.tw/LawClass/LawAll.aspx?PCode=D0080090" target="_blank" rel="noopener noreferrer">全國法規資料庫｜道路交通事故處理辦法</a></li>
      <li><a href="https://www.nfa.gov.tw/cht/index.php?act=article&amp;article_id=802&amp;code=print&amp;ids=68" target="_blank" rel="noopener noreferrer">消防署｜119 報案要領</a></li>
    </ul>
    <details>
      <summary>事故後續協助</summary>
      <p>在警方或醫療人員確認情況後，如有殯葬服務需求，可自行查閱。</p>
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
