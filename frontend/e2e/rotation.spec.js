import { test, expect } from '@playwright/test'
import { fileURLToPath } from 'node:url'

// 先建置 frontend 與 web。攔截所有請求，測試不需連接資料庫。
test.use({ viewport:{width:390,height:800}, geolocation:{latitude:25.0355,longitude:121.433} })
for (const base of ['web','frontend']) {
  test(base + ' 雙指旋轉、中斷、拖曳和回正後仍能查看路口報告', async ({page}) => {
    const h={id:14,level:'high',name:'試驗路口',lat:25.0355,lon:121.433,accident_count:9,filtered_count:9,along_m:90}
    await page.addInitScript(()=>localStorage.setItem('exploreView',JSON.stringify({lat:25.0355,lon:121.433,zoom:16})))
    await page.route('**/*',r=>{
     const url=new URL(r.request().url())
     if(url.hostname!=='127.0.0.1'){
     if(url.pathname.includes('/styles/'))return r.fulfill({json:{version:8,sources:{},layers:[{id:'bg',type:'background',paint:{'background-color':'#cfddda'}}]}})
     return r.abort()
     }
     if(url.pathname.startsWith('/api/'))return r.fulfill({json:{hotspots:[h],summary:{accidents:9,injuries:1},hourly:Array(24).fill(1),weekday:Array(7).fill(1),rain_risk:{},causes:[],collisions:[],vehicles:[],weather:[],recent_accidents:[],tables:[],database:{ok:true}}})
     return r.fulfill({path:fileURLToPath(new URL('../../'+base+'/dist'+(url.pathname==='/'?'/index.html':url.pathname),import.meta.url))})
    })
    await page.goto('http://127.0.0.1:18766/')
    const marker = page.locator('.hs-marker').first()
    await expect(marker).toBeVisible()
    const client = await page.context().newCDPSession(page)
    const send = (type, points) => client.send('Input.dispatchTouchEvent', {
      type, touchPoints: points.map(([x,y],id) => ({id,x,y}))
    })
    await send('touchStart', [[95,300],[295,300]])
    await send('touchMove', [[195,200],[195,400]])
    await send('touchEnd', [])
    const pane = page.locator('#map .leaflet-map-pane')
    await expect(pane).toHaveCSS('rotate','90deg')
    await send('touchStart', [[75,260],[205,260]])
    await send('touchCancel', [])
    const before = await marker.boundingBox()
    await send('touchStart', [[95,225]])
    for (let i=1;i<=6;i++) await send('touchMove', [[95+i*10,225]])
    await send('touchEnd', [])
    await expect.poll(async () => (await marker.boundingBox()).x).toBeGreaterThan(before.x+30)
    await marker.tap()
    await expect(page.locator('[data-open]').first()).toBeVisible()
    await page.locator('.map-compass').tap()
    await expect(pane).toHaveCSS('rotate','0deg')
    await page.locator('[data-open]').first().tap()
    await expect(page.getByText('什麼時候容易出事',{exact:true})).toBeVisible()
  })
}
