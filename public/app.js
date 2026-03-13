const meta = document.getElementById('meta');
const newsList = document.getElementById('newsList');
const tpl = document.getElementById('newsItemTemplate');
const refreshBtn = document.getElementById('refreshBtn');

function formatTime(iso) {
  if (!iso) return '未知时间';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '未知时间';
  return `${date.toLocaleDateString('zh-CN')} ${date.toLocaleTimeString('zh-CN')}`;
}

function renderNews(payload) {
  const { items = [], date, updatedAt, fallback } = payload;
  newsList.innerHTML = '';

  if (items.length === 0) {
    newsList.innerHTML = '<p>暂无新闻，请稍后刷新。</p>';
    return;
  }

  items.forEach((item, idx) => {
    const node = tpl.content.firstElementChild.cloneNode(true);
    const link = node.querySelector('a');
    const info = node.querySelector('.news-info');

    link.textContent = `${idx + 1}. ${item.title}`;
    link.href = item.link;
    info.textContent = `${item.source} · 发布时间：${formatTime(item.isoDate)} · 重要性评分：${item.score}`;

    newsList.appendChild(node);
  });

  meta.textContent = `日期：${date} ｜ 数据更新时间：${formatTime(updatedAt)}${fallback ? '（离线缓存）' : ''}`;
}

async function loadNews() {
  meta.textContent = '正在加载今日新闻...';
  refreshBtn.disabled = true;

  try {
    const res = await fetch('/api/news', { cache: 'no-store' });
    if (!res.ok) throw new Error(`请求失败：${res.status}`);
    const data = await res.json();
    localStorage.setItem('daily-world-news-cache', JSON.stringify(data));
    renderNews(data);
  } catch (error) {
    const cached = localStorage.getItem('daily-world-news-cache');
    if (cached) {
      renderNews(JSON.parse(cached));
      meta.textContent += '（当前显示浏览器缓存）';
    } else {
      meta.textContent = `加载失败：${error.message}`;
      newsList.innerHTML = '<p>网络或服务异常，请稍后重试。</p>';
    }
  } finally {
    refreshBtn.disabled = false;
  }
}

refreshBtn.addEventListener('click', loadNews);
loadNews();
