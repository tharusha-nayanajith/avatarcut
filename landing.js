const repo = 'https://github.com/tharusha-nayanajith/avatarcut'
const mode = document.body.className
const studio = mode === 'studio'
const cinema = mode === 'cinema'
const press = mode === 'press'
const svg = {
  play: '<path d="M6 4a1 1 0 0 1 1.5-.86l13 8a1 1 0 0 1 0 1.72l-13 8A1 1 0 0 1 6 20Z" fill="currentColor" stroke="none"/>',
  arrow: '<path d="M3 12h17m-7-7 7 7-7 7"/>',
  up: '<path d="M5 19 19 5M6 5h13v13"/>',
  github: '<path stroke="none" fill="currentColor" d="M12 .8a11.5 11.5 0 0 0-3.63 22.42c.58.1.79-.25.79-.56v-2.15c-3.2.7-3.87-1.36-3.87-1.36-.52-1.33-1.28-1.68-1.28-1.68-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.03 1.76 2.69 1.25 3.35.96.1-.74.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.25.45-2.28 1.18-3.09-.12-.29-.51-1.46.11-3.05 0 0 .96-.31 3.16 1.18a11 11 0 0 1 5.76 0c2.2-1.49 3.16-1.18 3.16-1.18.62 1.59.23 2.76.11 3.05.74.81 1.18 1.84 1.18 3.09 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.14v3.16c0 .32.21.67.8.56A11.5 11.5 0 0 0 12 .8Z"/>',
  menu: '<path d="M2 8h20M2 16h20"/>',
  close: '<path d="m5 5 14 14M5 19 19 5"/>',
  copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M5 16H3V3h13v2"/>',
  video: '<rect x="2" y="5" width="14" height="14" rx="2"/><path d="m16 10 6-4v12l-6-4"/>',
  mic: '<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3"/>',
  fit: '<path d="M3 9V3h6m6 0h6v6m0 6v6h-6M9 21H3v-6"/>',
  back: '<path d="M21 12H4m7-7-7 7 7 7"/>',
  box: '<path d="m12 2 10 5v10l-10 5-10-5V7Zm0 20V12M2 7l10 5 10-5"/>'
}
const icon = (name) => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${svg[name]}</svg>`
const mark = `<svg class="mark" viewBox="0 0 40 36" aria-hidden="true" fill="currentColor">
  <path d="M3 4.7C3 2 5.7.7 8 2l24 13.6c2 1.2 2 3.6 0 4.8L8 34c-2.3 1.3-5 0-5-2.7v-7.9L13 18 3 12.5Z"/>
  <path d="M21 8 32 1.8c2.4-1.4 5 .2 5 2.8V16L21 8Zm0 20 16-8v11.4c0 2.6-2.6 4.2-5 2.8L21 28Z" opacity=".62"/>
</svg>`
const brand = `<a href="#top" class="brand">${mark}AvatarCut</a>`
const external = (label, url) => `<a href="${url}" target="_blank" rel="noopener">${label} ${icon('up')}</a>`
const start = (label='Get started') => `<button class="btn primary" data-start>${label} ${icon('arrow')}</button>`
const watch = `<button class="btn watch" data-video="0">${icon('play')} Watch demo</button>`
const header = `<header class="wrap">${brand}
  <nav id="navigation"><a href="#workflow">How it works</a>${studio?'<a href="#products">Product cards</a>':''}<a href="#examples">Examples</a>${studio?'<a href="#monetization">Monetization</a><a href="#faq">FAQ</a>':''}${external('Docs',repo+'#quickstart')}</nav>
  <div class="head-actions"><a class="git" href="${repo}" target="_blank" rel="noopener">${icon('github')}<span>GitHub</span></a>
  ${cinema || press ? start() : ''}
  <button class="hamburger" aria-label="Toggle navigation" aria-expanded="false" aria-controls="navigation">${icon('menu')}</button></div>
</header>`

// RMS levels from the narration in the opening clip.
const levels = [95,91,90,58,90,48,53,79,32,11,62,93,71,60,24,90,83,92,74,57,87,73,63,84,50,23,8,77,58,81,97,83,73,63,34,67,84,45,30,8,60,94,94,88,47,32,74,88,68,49,67,53,26,13,9,80,59,19,8,53,79,61,28,18,8,19,71,54,62,52,8,25,67,14,8,79,88,49,63,66,70,59,84,74,53,23,8,18,77,93,67,33,12,63,21,40,61,74,71,39,66,46,10,39,80,49,70,69,74,68,23,7,55,90,93,75,26,81,72,74,80,63,16,62,92,45,41,44,69,79,51,81,72,27,48]
const wave = (count) => `<span class="wave" aria-hidden="true">${Array.from({length:count},(_,i)=>{
  const height = press ? levels[i] : 10+Math.abs(Math.sin(i*2.3)*Math.cos(i*.18)*70)+13*Math.sin(i*.4)**2
  return `<i style="height:${height.toFixed(1)}%"></i>`
}).join('')}</span>`

const portraits = [
  ['jesse-bryan','Man in a blue polo'],['p-pearline-hayes','Woman in a green blouse'],
  ['maureen','Woman in glasses'],['travel','Travel presenter'],
  ['jack-freeman','Man in a plaid shirt'],['sonia-lee','Woman in a garden'],['p-hollis-bee','Woman by beehives']
]
function studioHero(){
  return `<div class="intro wrap">
    <h1>Your script, <em>in motion.<svg viewBox="0 0 340 22" aria-hidden="true"><path d="M5 19Q112 -4 330 9Q181 5 88 19" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="3.5"/></svg></em></h1>
    <p>Build a YouTube channel around a recurring AI presenter.<br class="wide"> Turn each script into a long-form video with B-roll, captions and a link to your guide.</p>
    <div class="actions">${start()}<a class="btn watch" href="#workflow">${icon('play')} Watch demo</a></div>
  </div>
  <div class="license-line">${icon('github')} Open source · MIT license</div>
  <div class="fan" aria-label="Presenter portrait concepts">
    ${portraits.map(([file,alt],i)=>`<figure style="--n:${i-3};--dist:${Math.abs(i-3)}">
      <img src="assets/${file}.webp" alt="${alt}">${i===3 ? `<a class="listen" href="#workflow" aria-label="Watch the travel example">${icon('play')}${wave(35)}</a>` : ''}
    </figure>`).join('')}
  </div>`
}

const scenes = [
  ['ridge','The ascent','Hiker standing on a ridge in golden light'],
  ['wave','Open water','Ocean swells seen from the waterline'],
  ['van','On the road','Yellow van in a red rock canyon'],
  ['lake','Still waters','Pink sunset reflected in a mountain lake'],
  ['hills','Last light','Hazy hills at dusk'],
  ['stars','After dark','Milky Way over a mountain range']
]
function cinemaHero(){
  return `<img class="backdrop" src="assets/ridge.webp" alt="${scenes[0][2]}">
  <div class="intro wrap">
    <span class="eyebrow"><i></i> Open-source video studio</span>
    <h1>From script<br>to <em>screen.</em></h1>
    <p>Direct your AI presenter, B-roll and captions from a single script. Review every scene before the final render.</p>
    <div class="actions">${start()}${watch}</div>
  </div>
  <div class="reel wrap">
    <div class="reel-label"><span>Sample storyboard</span><span aria-live="polite" id="scene-label">01 &nbsp; / &nbsp; 06</span></div>
    <div class="scene-list">${scenes.map(([file,title],i)=>`<button data-scene="${i}" aria-pressed="${i===0}"><img src="assets/${file}.webp" alt=""><span>0${i+1} &nbsp; ${title}</span></button>`).join('')}</div>
  </div>`
}

function pressHero(){
  const points=Array.from({length:32},(_,i)=>{
    const r=i%2?52:62
    const angle=i*Math.PI/16
    return [64+Math.cos(angle)*r,64+Math.sin(angle)*r].join(',')
  })
  return `<div class="intro wrap">
    <div class="pitch">
      <h1>Script in.<br><em>Video out.</em></h1>
      <p>Give AvatarCut a script or recording. It cuts between an AI presenter and B-roll, syncs the captions and renders your video in 1080p.</p>
      <div class="actions">${start('Get AvatarCut')}<a href="#examples">See examples ${icon('arrow')}</a></div>
    </div>
    <div class="desk">
      <div class="editor">
        <div class="monitor">
          <video playsinline preload="metadata" poster="assets/host.webp" src="assets/opening-hook.mp4" aria-label="AvatarCut opening hook"></video>
          <button class="big-play" aria-label="Play opening hook">${icon('play')}</button>
        </div>
        <div class="transport"><button class="small-play" aria-label="Play or pause clip">${icon('play')}</button><span id="stamp">00:00</span> / 00:45
          <button data-video="0" aria-label="Expand clip">${icon('fit')}</button>
        </div>
        <div class="tracks">
          ${icon('video')}<div class="cells">${Array.from({length:6},(_,i)=>`<span style="background-position:${20*i}% center"></span>`).join('')}</div>
          ${icon('mic')}${wave(135)}
          <div class="seek"><i></i><input aria-label="Seek through demo" type="range" min="0" max="45" step=".1" value="0"></div>
        </div>
      </div>
      <svg class="burst" viewBox="0 0 128 128" aria-label="1080p"><polygon fill="#ff633d" stroke="currentColor" stroke-width="2.5" points="${points.join(' ')}"/><text x="64" y="75" text-anchor="middle" font-family="Anton" font-size="29">1080p</text></svg>
    </div>
  </div>
  <div class="ticker"><div class="wrap">${['AI presenters','Word-level timing','B-roll','Storyboards','1080p export'].map(item=>`<span>${item}</span>`).join('')}</div></div>`
}

const steps=[
  ['Start with your words','Choose a voice for your script or bring a recording. AvatarCut maps each word to its place in the audio.'],
  ['Review the storyboard','Check the cuts between your presenter and B-roll. Swap out shots before you approve the presenter and final render.'],
  ['Render your cut','Export a 1080p MP4 with synchronized captions. Render on your machine with Remotion or in the cloud with AWS Lambda.']
]
const demos=[
  ['opening-hook','Opening hook','host','00:45'],
  ['splitscreen','Split-screen explainer','split','00:35'],
  ['product-card','Product callout','card','00:25']
]
const workflow = studio ? '<section id="workflow" class="wrap section"></section>' : `<section id="workflow" class="wrap section">
  <h2>${cinema?'In the <em>edit room.</em>':'How it works'}</h2>
  <div class="steps">${steps.map(([title,copy],i)=>`<article><span>0${i+1}</span><h3>${title}</h3><p>${copy}</p></article>`).join('')}</div>
</section>`
const examples = `<section id="examples" class="wrap section">
  <h2>${studio?'Made with <em>AvatarCut.</em>':cinema?'Watch the <em>cuts.</em>':'See the cuts'}</h2>
  <p>${studio?'See how one travel episode moves from a story to an explanation to a book recommendation.':'Three clips from a single production with 124 planned scenes and a runtime of 10:28.'}</p>
  <div class="clips">${demos.map(([,name,poster,length],i)=>`<button data-video="${i}">
    <span class="poster"><img loading="lazy" src="assets/${poster}.webp" alt=""><b>${icon('play')}</b></span>
    <span class="clip-title">${name} <small>${length}</small></span></button>`).join('')}</div>
</section>`
const install = 'git clone '+repo+'.git\ncd avatarcut\nnpm install'
document.body.innerHTML=`<main id="top">
  <div class="hero">${header}${studio?studioHero():cinema?cinemaHero():pressHero()}</div>
  ${cinema?examples+workflow:workflow+examples}
  <section class="outro"><div class="wrap"><h2>${press?'Make your first cut.':'Make your first <em>cut.</em>'}</h2>${start('Get AvatarCut')}</div></section>
</main>
<footer class="wrap">${brand}<span>Open source · MIT License${studio?' · <button id="credits-link" aria-haspopup="dialog">Media credits</button>':''}</span>${external('GitHub',repo)}</footer>
${studio ? `<dialog id="credits" aria-labelledby="credits-title">
  <button class="close" aria-label="Close credits">${icon('close')}</button>
  <h3 id="credits-title">Media credits</h3>
  <p>The center portrait and travel episode show AvatarCut’s presenter. The six surrounding portraits illustrate other presenter styles and are not included with AvatarCut.</p>
  ${external('Headcast · Pearline and Hollis','https://headcast.ai/')}
  ${external('TubeAvatar · Jesse, Maureen, Jack and Sonia','https://tubelab.net/tubeavatar')}
  <p>The interviews and their thumbnails belong to their YouTube creators. The MIT license covers the code. Third-party media retain their own rights.</p>
</dialog>` : ''}
<dialog id="setup" aria-labelledby="setup-title">
  <button class="close" aria-label="Close">${icon('close')}</button>
  <h3 id="setup-title">Run AvatarCut locally</h3>
  <p>Install Node.js 24, Git and FFmpeg, then run these commands in your terminal.</p>
  <div class="code"><pre>${install}</pre><button aria-label="Copy install commands" id="copy">${icon('copy')}</button></div>
  <p>Set up your providers, then start the web studio with <code>npm run ui</code>. The code is open source. Voice, avatar and cloud services may charge separately.</p>
  ${external('Read the setup guide',repo+'#quickstart')}
</dialog>
<dialog id="player" aria-labelledby="clip-name">
  <button class="close" aria-label="Close">${icon('close')}</button>
  <h3 id="clip-name"></h3><video playsinline controls></video><div class="player-meta"></div>
</dialog>
${studio ? `<dialog id="interview" aria-labelledby="interview-name">
  <button class="close" aria-label="Close interview">${icon('close')}</button>
  <h3 id="interview-name"></h3><div class="youtube-player"></div>
  <a target="_blank" rel="noopener">Watch on YouTube ${icon('up')}</a>
</dialog>` : ''}`

const $ = selector=>document.querySelector(selector)
const all = selector=>document.querySelectorAll(selector)
if(studio) $('#credits-link').onclick=()=>$('#credits').showModal()
const menu=$('.hamburger')
menu.onclick=()=>menu.setAttribute('aria-expanded',String($('header').classList.toggle('open')))
$('nav').onclick=()=>{ if($('header').classList.contains('open'))menu.click() }
all('dialog').forEach(dialog=>{
  dialog.querySelector('.close').onclick=()=>dialog.close()
  dialog.onclick=e=>{if(e.target===dialog){
    const {top,left,right,bottom}=dialog.getBoundingClientRect()
    if(e.clientX<left||e.clientX>right||e.clientY<top||e.clientY>bottom)dialog.close()
  }}
})
all('[data-start]').forEach(btn=>btn.onclick=()=>{
  $('.monitor video')?.pause()
  $('#setup').showModal()
})
$('#copy').onclick=async function(){
  try {
    await navigator.clipboard.writeText(install)
    this.innerText='Copied'
    setTimeout(()=>this.innerHTML=icon('copy'),1800)
  } catch {
    const range = document.createRange()
    range.selectNodeContents($('pre'))
    getSelection().removeAllRanges()
    getSelection().addRange(range)
    this.innerText='Ctrl+C'
  }
}
const player=$('#player video')
function openClip(btn){
  const [file,title]=demos[btn.dataset.video]
  const inline=$('.monitor video')
  inline?.pause()
  $('#clip-name').textContent=title
  $('.player-meta').innerHTML=external('Original 1080p MP4',repo+'/releases/download/v1.0.0/avatarcut-demo-'+file+'.mp4')
  player.src='assets/'+file+'.mp4'
  if(btn.closest('.transport'))player.currentTime=inline.currentTime
  $('#player').showModal()
  player.play().catch(()=>{})
}
all('[data-video]').forEach(btn=>btn.onclick=()=>openClip(btn))
$('#player').onclose=()=>player.pause()
if(cinema)all('[data-scene]').forEach(btn=>btn.onclick=()=>{
  const i=Number(btn.dataset.scene)
  all('[data-scene]').forEach(b=>b.setAttribute('aria-pressed',String(btn===b)))
  $('.backdrop').src='assets/'+scenes[i][0]+'.webp'
  $('.backdrop').alt=scenes[i][2]
  $('#scene-label').textContent='0'+(i+1)+'  /  06'
})
if(press){
  const video=$('.monitor video')
  const seek=$('.seek input')
  const toggle=()=>video.paused?video.play():video.pause()
  $('.big-play').onclick=toggle
  $('.small-play').onclick=toggle
  video.onclick=toggle
  video.onplay=()=>{
    $('.big-play').hidden=true
    $('.small-play').innerHTML='<svg viewBox="0 0 24 24"><path d="M5 4h5v16H5zm9 0h5v16h-5z"/></svg>'
  }
  video.onpause=()=>{
    $('.big-play').hidden=false
    $('.small-play').innerHTML=icon('play')
  }
  const update=t=>{
    $('#stamp').textContent='00:'+String(Math.floor(t)).padStart(2,'0')
    $('.seek i').style.left=(t/45*100)+'%'
  }
  video.ontimeupdate=()=>{seek.value=video.currentTime;update(video.currentTime)}
  seek.oninput=()=>{ video.preload='auto';video.currentTime=Number(seek.value);update(seek.value) }
}
