// Read-only tour of the travel episode. No generation services are called.
const tourScenes = [
  ['travel','Presenter','0:00','2.8s','Open on the host','The host introduces Ron directly to the viewer. AvatarCut sets aside this line for the AI presenter.'],
  ['balcony','Motion clip','0:03','5.2s','Cut to the condo','The narration mentions Hua Hin. AvatarCut generated a balcony with paperwork on the table, then animated the still.'],
  ['invite','Split screen','0:09','3.7s','Keep the host in frame','A wedding invitation appears beside the presenter when he explains why Ron flew home.'],
  ['stamp','Motion clip','0:13','4.3s','Show the passport stamp','The view switches to the traveler’s perspective at immigration. Compare the original picture with the motion clip.'],
  ['passport','Still image','0:18','2.8s','Hold on the detail','A close-up of the entry stamp gives the viewer time to read the number that matters.']
]
const stageButtons = ['Presenter','Storyboard','Final cut']
const launch = $('#finished')
launch.insertAdjacentHTML('beforebegin',`
  <div class="tour-tabs" role="group" aria-label="Production stages">
    ${stageButtons.map((label,i)=>`<button data-stage="${i}" aria-pressed="false"><span>${i+1}</span>${label}</button>`).join('')}
  </div>
  <article class="host-view tour-view">
    <div class="host-photo">
      <img src="assets/travel.webp" alt="The travel channel’s presenter seated in his home">
      <audio preload="none" src="assets/narration.mp3"></audio>
      <button class="sample" aria-label="Play voice sample">${icon('play')}<span>Hear his voice</span>${wave(31)}<time>0:09</time></button>
    </div>
    <div class="tour-text">
      <h3>Set up the host once.</h3>
      <p>Save a portrait and a voice for your channel. For each episode, paste a script or bring a recording. This travel channel used recorded narration.</p>
      <div class="raw-line"><small>From the travel script</small>“Ron had been living in Thailand for three years. Retirement extension, a condo in Hua Hin, every form filed on time.”</div>
      <button data-go="1" class="tour-next">See how AvatarCut plans the shots ${icon('arrow')}</button>
    </div>
  </article>
  <article class="board-view tour-view" hidden>
    <div class="board-media">
      <div class="frame"></div>
      <div class="board-strip" role="group" aria-label="Opening storyboard scenes">
        ${tourScenes.map(([asset,kind,time],i)=>`<button data-tile="${i}" aria-label="Scene ${i+1}, ${kind}, ${time}"><img src="assets/${asset}.webp" alt=""><small>${time}</small></button>`).join('')}
      </div>
    </div>
    <div class="tour-text">
      <small class="scene-detail"></small>
      <h3 id="scene-name"></h3>
      <p id="scene-reason"></p>
      <p>AvatarCut plans each cut around the narration. Before you approve the render, you can replace a shot with your own file or regenerate just that scene.</p>
      <button class="tour-next" data-go="2">Watch the finished cut ${icon('arrow')}</button>
    </div>
  </article>`)
launch.classList.add('tour-view')
const voice = $('.host-photo audio')
const sample = $('.sample')
const voiceLabel = $('.sample span:first-of-type')
function voiceState() {
  sample.querySelector('svg').outerHTML=voice.paused?icon('play'):pauseIcon
  voiceLabel.textContent=voice.paused?'Hear his voice':'Pause sample'
  sample.setAttribute('aria-label',voice.paused?'Play voice sample':'Pause voice sample')
}
sample.onclick=()=>voice.paused?voice.play():voice.pause()
voice.onplay=voice.onpause=voiceState
voice.ontimeupdate=()=>{
  $('.sample time').textContent=clock(Math.ceil(8.76-voice.currentTime))
  all('.sample i').forEach((bar,i)=>bar.classList.toggle('lit',i/31 < voice.currentTime/8.76))
}
function selectScene(index) {
  const [asset,kind,time,duration,title,reason]=tourScenes[index]
  $('.frame video')?.pause()
  const thumb=`<img src="assets/${asset}.webp" alt="${title}">`
  const split=asset==='invite'
  const motion=kind==='Motion clip'
  $('.frame').innerHTML=(split ? '<img src="assets/travel.webp" alt="Presenter">' : '') + thumb +
    (motion ? `<video hidden playsinline muted loop src="assets/${asset}.mp4" preload="none"></video>
      <button class="motion-toggle">${icon('play')} Play motion</button>` : '')
  if (motion) {
    const clip=$('.frame video')
    const toggle=$('.motion-toggle')
    toggle.onclick=()=>{
      const play=clip.paused
      $('.frame img').hidden=play
      clip.hidden=!play
      if(play)clip.play()
      else clip.pause()
      toggle.innerHTML=play?pauseIcon+' Show still':icon('play')+' Play motion'
    }
  }
  $('.scene-detail').textContent='Scene '+(index+1)+' of 124  ·  '+kind+'  ·  '+duration
  $('#scene-name').textContent=title
  $('#scene-reason').textContent=reason
  all('[data-tile]').forEach((btn,i)=>btn.setAttribute('aria-pressed',String(i===index)))
}
all('[data-tile]').forEach(btn=>btn.onclick=()=>selectScene(Number(btn.dataset.tile)))
selectScene(1)
function changeStage(n) {
  if(n!==2)movie.pause()
  if(n!==0)voice.pause()
  if(n!==1 && $('.frame video') && !$('.frame video').paused) $('.motion-toggle').click()
  all('[data-stage]').forEach((b,i)=>b.setAttribute('aria-pressed',String(i===n)))
  all('.tour-view').forEach((panel,i)=>panel.hidden=n!==i)
  $('.studio-note').hidden=n!==2
}
all('[data-stage]').forEach(button=>button.onclick=()=>changeStage(Number(button.dataset.stage)))
all('[data-go]').forEach(button=>button.onclick=()=>{
  const stage=Number(button.dataset.go)
  changeStage(stage)
  all('[data-stage]')[stage].focus({preventScroll:true})
  $('.tour-tabs').scrollIntoView({block:'start'})
  if(stage===2 && movie.paused)toggleDemo()
})
all('.studio .watch, .listen').forEach(link=>link.onclick=()=>{
  changeStage(2)
  if(movie.paused)toggleDemo()
})
changeStage(0)

const examplesPanel=$('#examples')
examplesPanel.insertAdjacentHTML('beforebegin',`
  <section id="products" class="offer">
    <div class="wrap offer-layout">
      <div>
        <h2>Your guide,<br><em>right on cue.</em></h2>
        <p>At 6:38, the host mentions his Thailand guide. AvatarCut shows the cover and a QR code while he explains what’s inside, then cuts back to the lesson.</p>
        <p>Save a product image, title and link once. Reuse the same offer whenever a new episode mentions it.</p>
        <button class="tour-next" data-callout data-video="2">${icon('play')} Watch the 25-second example</button>
      </div>
      <div class="offer-demo">
        <div class="offer-video">
          <img src="assets/balcony.webp" alt="Sample product card over a view of Hua Hin">
          <canvas width="294" height="294" aria-label="QR code for the link entered below"></canvas>
          <div class="lower-third">
            <img src="assets/guide.webp" alt="Eyes Wide Open book">
            <div><strong>Eyes Wide Open</strong><span></span></div>
          </div>
        </div>
        <div class="offer-controls">
          <div class="control-head"><strong>Try your own product card</strong><button type="button" id="reset-url">Reset</button></div>
          <div class="url-row"><label for="book-title">Title</label><input id="book-title" maxlength="48" autocomplete="off" value="Eyes Wide Open"></div>
          <div class="url-row"><label for="product-url">Link</label><input type="url" id="product-url" autocapitalize="none" autocomplete="off" spellcheck="false" aria-describedby="url-info" value="http://www.frankknowsabroad.store/"></div>
          <small id="url-info" aria-live="polite"></small>
        </div>
      </div>
    </div>
  </section>`)
const urlField=$('#product-url')
const qrCanvas=$('.offer-video canvas')
const codeStatus=$('#url-info')
function updateQr() {
  let url
  try {
    url=new URL(urlField.value.trim())
    if(!['https:','http:'].includes(url.protocol)||url.username||url.password)throw Error()
  } catch { url=null }
  const tooLong=url && new TextEncoder().encode(url.href).length>106
  qrCanvas.hidden=!url||Boolean(tooLong)
  urlField.setAttribute('aria-invalid',String(qrCanvas.hidden))
  $('.lower-third span').textContent=qrCanvas.hidden?'No link':url.hostname.replace(/^www\./,'')
  if(qrCanvas.hidden) {
    codeStatus.textContent=tooLong?'Use a shorter link. The QR limit is 106 bytes.':'Enter a complete web address starting with https:// or http://.'
    return
  }
  const matrix=AvatarCutQR.qrMatrix(url.href)
  const scale=8
  qrCanvas.width=qrCanvas.height=(matrix.length+8)*scale
  const ctx=qrCanvas.getContext('2d')
  ctx.fillStyle='white'
  ctx.fillRect(0,0,qrCanvas.width,qrCanvas.height)
  ctx.fillStyle='black'
  matrix.forEach((row,y)=>row.forEach((dot,x)=>{if(dot)ctx.fillRect((x+4)*scale,(y+4)*scale,scale,scale)}))
  codeStatus.textContent='Scan the preview to test it. The link stays in your browser.'
}
urlField.oninput=updateQr
const bookTitle=$('#book-title')
bookTitle.oninput=()=>$('.lower-third strong').textContent=bookTitle.value.trim()||'Your guide'
$('#reset-url').onclick=()=>{
  urlField.value=urlField.defaultValue
  bookTitle.value=bookTitle.defaultValue
  bookTitle.oninput()
  updateQr()
}
updateQr()
$('[data-callout]').onclick=e=>{movie.pause();openClip(e.currentTarget)}
all('[data-video],[data-start]').forEach(button=>button.addEventListener('click',()=>voice.pause()))

const interviews = [
  { id:'lKb1qz0pv9c', start:2218, title:'Selling one ebook across several channels' },
  { id:'CVzXeDRSOd4', start:3440, title:'Turning a long-form lesson into a paid guide' },
  { id:'zIOZXqWrHgM', start:2084, title:'Adding affiliate links and memberships' }
]
const revenueSection = `
  <section id="monetization" aria-labelledby="revenue-title">
    <div class="wrap revenue-layout">
      <div class="revenue-copy">
        <h2 id="revenue-title">How AI channels <em>make money.</em></h2>
        <dl>
          <dt>YouTube ad revenue</dt>
          <dd>Once YouTube approves a channel for ads, the creator can earn a share of ad revenue on eligible videos. Using an AI presenter doesn’t guarantee approval.</dd>
          <dt>Sales of your own guides</dt>
          <dd>Explain a visa rule in the episode, then offer a paid travel checklist. An <a href="#products">AvatarCut product card</a> lets viewers scan a QR code and buy the guide on your site.</dd>
          <dt>Affiliate commissions</dt>
          <dd>Link to the luggage featured in a packing tutorial and disclose the partnership. When a viewer buys through that link, the retailer may pay you a commission.</dd>
        </dl>
      </div>
      <div class="interviews">
        <h3>Creator interviews</h3>
        ${interviews.map(({id,start,title},i)=>{
          const timestamp = Math.floor(start/60)+':'+String(start%60).padStart(2,'0')
          return `<a class="interview-link" data-interview="${i}" href="https://www.youtube.com/watch?v=${id}&amp;t=${start}s" target="_blank" rel="noopener">
            <span class="interview-art"><img loading="lazy" src="assets/${id}.webp" alt=""><span>${icon('play')}</span></span>
            <span><strong>${title}</strong><small>YouTube · Start at ${timestamp} ${icon('up')}</small></span>
          </a>`
        }).join('')}
        <p>These creators discuss their own channels. Their reported earnings are unverified and don’t represent AvatarCut results.</p>
      </div>
    </div>
  </section>`

const questions=[
  ['What do I need to make my first video?', 'Install Node.js 24 and FFmpeg, clone the repository and connect your providers. In the local web studio, add a portrait you have permission to use, choose a voice and paste your script. You can also supply a recorded voiceover.'],
  ['How does AvatarCut choose the visuals?', 'It lines up the narration word by word, breaks it into scenes and decides when to show the host. It can generate stills, animate selected shots or look for footage when search is enabled. Check the rights to outside footage before publishing.'],
  ['Do I need a HeyGen API key?', 'You can connect HeyGen through its API or use manual mode. AvatarCut groups the presenter’s lines into audio files of up to a minute. Make a video for each file in HeyGen and import the results. AvatarCut cuts them back into their scenes.'],
  ['Can I control what I spend?', 'Set a budget for the project or per minute and limit the presenter’s time on screen. Check the spend log as the project runs. Voice, image, avatar and cloud services have their own plans and fees.'],
  ['Can I automate a series?', 'Yes. Reuse a saved presenter and product across scripts. Start and resume projects from the command line or the local web studio. The pipeline pauses for storyboard approval before the final steps. You handle the channel, upload and publishing.'],
  ['Where does the video render?', 'Export a 1080p MP4 in landscape or vertical format. Use Remotion on your computer or configure AWS Lambda for distributed rendering. The local studio still sends material to the external services you choose.']
]
examplesPanel.insertAdjacentHTML('afterend',`
  <section class="production wrap" id="costs">
    <div class="run-info">
      <h2>Inside one <em>episode.</em></h2>
      <p>For this travel guide, the host appeared for just under two minutes. B-roll carried the story between appearances.</p>
      <dl><div><dt>Runtime</dt><dd>10:28</dd></div><div><dt>Host on screen</dt><dd>1:57</dd></div><div><dt>Scenes</dt><dd>124</dd></div></dl>
      <div class="mix" aria-label="26 presenter scenes and 98 B-roll scenes"></div>
      <div class="mix-label"><span>26 presenter scenes</span><span>98 B-roll scenes</span></div>
    </div>
    <div class="receipt">
      <h3>Recorded project spend</h3>
      <dl>
        <div><dt>Motion generation</dt><dd>$1.55</dd></div>
        <div><dt>AWS Lambda · two renders</dt><dd>$0.55</dd></div>
        <div><dt>Transcription and timing</dt><dd>$0.09</dd></div>
        <div><dt>Total across runs</dt><dd>$2.19</dd></div>
      </dl>
      <p>One project’s cost log, rounded to cents. Excludes subscriptions and any voice or HeyGen charges billed outside AvatarCut.</p>
    </div>
  </section>
  ${revenueSection}
  <section id="faq" class="wrap faq">
    <div><h2>Before you <em>start.</em></h2>${external('Read the setup guide',repo+'#quickstart')}</div>
    <div>${questions.map(([q,a])=>`<details><summary>${q}</summary><p>${a}</p></details>`).join('')}</div>
  </section>`)
const interviewDialog=$('#interview')
const interviewSlot=$('.youtube-player')
all('[data-interview]').forEach(link=>link.addEventListener('click',event=>{
  if(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
  movie.pause()
  voice.pause()
  // File previews cannot send the HTTP referrer YouTube requires. Keep the timestamped link.
  if(location.protocol==='file:') return
  event.preventDefault()
  const {id,start,title}=interviews[Number(link.dataset.interview)]
  const embed=document.createElement('iframe')
  embed.title=title
  embed.allow='autoplay; encrypted-media; picture-in-picture; fullscreen'
  embed.allowFullscreen=true
  embed.referrerPolicy='strict-origin-when-cross-origin'
  embed.src=`https://www.youtube-nocookie.com/embed/${id}?start=${start}&autoplay=1&playsinline=1&rel=0`
  $('#interview-name').textContent=title
  interviewDialog.querySelector('a').href=link.href
  interviewSlot.replaceChildren(embed)
  interviewDialog.showModal()
}))
interviewDialog.addEventListener('close',()=>interviewSlot.replaceChildren())
$('.clips').querySelectorAll('button').forEach((button,i)=>{
  const caption=document.createElement('p')
  caption.textContent=[
    'Open on a personal story, then cut to the places and documents the host describes.',
    'Keep the presenter visible while a supporting image explains the point beside him.',
    'Give viewers a way to find the book while the presenter talks about it.'
  ][i]
  button.append(caption)
})
