// Timings and waveform for the published travel example.
const project = {
  topic: 'Travel advice', key: 'travel', clip: 'opening-hook',
  waveform: [95, 79, 76, 56, 55, 68, 75, 46, 90, 86, 67, 75, 75, 27, 66, 68, 90, 75, 48, 73, 33, 54, 96, 73, 59, 81, 60, 45, 18, 66, 41, 42, 72, 25, 10, 59, 64, 15, 54, 11, 84, 58, 71, 70, 67, 42, 17, 88, 55, 46, 30, 69, 60, 57, 34, 67, 62, 67, 62, 13, 85, 80, 67, 73, 74, 45, 77, 41, 63, 68, 76, 40],
  length: 45,
  shots: [[0,'Presenter'],[4.5,'Hua Hin balcony'],[12,'Travel documents'],[17,'Passport stamp'],[23,'At the airport']],
  pages: [
    [[0, 'Ron had been living in Thailand for three years.'],
     [3.4, 'Retirement extension, a condo in Hua Hin, every form filed on time.'],
     [9.25, 'Then his daughter got married in Phoenix, and he flew home for a week.']],
    [[13.59, 'When he landed back in Bangkok, the immigration officer stamped his passport.'],
     [18.46, 'Thirty days. The stamp a tourist gets.'],
     [22.09, 'Ron thought it was a mistake. It wasn’t.']],
    [[25.14, 'His retirement extension had ended the day he left Thailand.'],
     [29.37, 'Three years of paperwork, gone, because of one permit he never bought.'],
     [34.75, 'A permit that costs about thirty dollars.']],
    [[37.64, 'Before this video is over, I’ll tell you exactly what it is,'],
     [41.24, 'and two other mistakes that can cost you money or your right to stay.']]
  ]
}
const demo = $('#workflow')
const pauseIcon = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor"><path d="M5 4h5v16H5zm9 0h5v16h-5z"/></svg>'
const clock = seconds => '0:' + String(Math.floor(seconds)).padStart(2,'0')
demo.innerHTML = `
  <h2>How it <em>works.</em></h2>
  <p class="lead">Explore a real episode from a travel channel, from the first recording to the finished cut.</p>
  <div class="cut" id="finished">
    <div class="copy-side">
      <div class="paper-label"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="M5 2h10l5 5v15H5zM14 2v6h6M9 12h7m-7 5h5"/></svg>Script
        <div class="turn">
          <button aria-label="Previous script passage">${icon('back')}</button>
          <span></span>
          <button aria-label="Next script passage">${icon('arrow')}</button>
        </div>
      </div>
      <div class="passage"></div>
      <div class="sound">
        <button class="transport-toggle" aria-label="Play demo">${icon('play')}</button>
        <div class="meter">${wave(72)}<input type="range" step=".05" value="0" min="0" aria-label="Playback position"></div>
        <time></time>
      </div>
    </div>
    <div class="screen-side">
      <div class="footage">
        <video playsinline preload="metadata" aria-label="Finished clip"></video>
        <button class="play-cut" aria-label="Play video">${icon('play')}</button>
      </div>
      <div class="shots" role="group" aria-label="Jump to a scene"></div>
    </div>
  </div>
  <p class="studio-note">Select a sentence to see where the presenter, split screens and B-roll land in the finished video.</p>`
const movie = $('.footage video')
const position = $('.meter input')
let pageNumber = -1

function sync(t) {
  const current = project.pages.findLastIndex(page=>page[0][0]<=t)
  if (current!==pageNumber) {
    pageNumber=current
    $('.turn span').textContent = (current+1)+' / '+project.pages.length
    $('.turn button:first-child').disabled = current===0
    $('.turn button:last-child').disabled = current===project.pages.length-1
    all('.passage > div').forEach((group,i)=>group.inert=current!==i)
  }
  const active=project.pages[current].findLastIndex(([time])=>t>=time)
  all('.passage > div:not([inert]) [data-line]').forEach((line,i)=>line.classList.toggle('spoken',i===active))
  const shot=project.shots.findLastIndex(([time])=>t>=time)
  all('[data-shot]').forEach((btn,i)=>btn.setAttribute('aria-current',String(shot===i)))
  position.value=t
  all('.meter i').forEach((bar,i)=>bar.classList.toggle('played',i<72*t/project.length))
  $('.sound time').textContent=clock(t)+' / '+clock(project.length)
}
function seekTo(time) {
  movie.currentTime=time
  sync(time)
}
function setupDemo() {
  movie.src='assets/'+project.clip+'.mp4'
  movie.poster='assets/'+project.key+'.webp'
  movie.setAttribute('aria-label',project.topic+' video excerpt')
  position.max=project.length
  // Overlay the passages so the player stays put when the narration advances.
  $('.passage').innerHTML = project.pages.map(lines=>`<div>${lines.map(([time,text])=>
    `<a href="#workflow" data-line="${time}">${text}</a>`).join(' ')}</div>`).join('')
  all('[data-line]').forEach(line=>line.onclick=e=>{e.preventDefault();seekTo(Number(line.dataset.line))})
  all('.meter i').forEach((bar,i)=>bar.style.height=project.waveform[i]+'%')
  $('.shots').innerHTML=project.shots.map(([time,name],i)=>
    `<button data-shot="${time}" aria-label="Jump to ${name} at ${clock(time)}"><img src="assets/${project.key}-${i}.webp" alt=""><small>${clock(time)}</small></button>`).join('')
  all('[data-shot]').forEach(button=>button.onclick=()=>seekTo(Number(button.dataset.shot)))
  sync(0)
}
function toggleDemo(){
  if(movie.paused) movie.play().catch(()=>{ movie.controls=true })
  else movie.pause()
}
function playback(){
  const paused=movie.paused
  if (!paused) movie.controls=true
  $('.play-cut').hidden=movie.controls
  $('.transport-toggle').innerHTML=paused?icon('play'):pauseIcon
  $('.transport-toggle').setAttribute('aria-label',paused?'Play demo':'Pause demo')
}
movie.onplay=movie.onpause=playback
movie.ontimeupdate=()=>sync(movie.currentTime)
position.oninput=()=>seekTo(Number(position.value))
$('.turn button:first-child').onclick=()=>seekTo(project.pages[pageNumber-1][0][0])
$('.turn button:last-child').onclick=()=>seekTo(project.pages[pageNumber+1][0][0])
$('.play-cut').onclick=$('.transport-toggle').onclick=toggleDemo
all('[data-video],[data-start]').forEach(button=>button.addEventListener('click',()=>movie.pause()))
setupDemo()
