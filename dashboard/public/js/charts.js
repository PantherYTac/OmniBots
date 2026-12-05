/**
 * Chart.js Analytics Renderer — Linear / Vercel Minimalist Theme
 */

function renderActivityChart(canvasId, labels, messageData, xpData) {
  const ctx = document.getElementById(canvasId);
  if (!ctx) return;

  new Chart(ctx, {
    type: 'line',
    data: {
      labels: labels || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
      datasets: [
        {
          label: 'Messages',
          data: messageData || [65, 89, 120, 145, 190, 240, 210],
          borderColor: '#6366F1',
          backgroundColor: 'rgba(99, 102, 241, 0.08)',
          borderWidth: 1.75,
          fill: true,
          tension: 0.25,
          pointBackgroundColor: '#6366F1',
          pointBorderColor: '#111113',
          pointBorderWidth: 1.5,
          pointRadius: 3
        },
        {
          label: 'XP Earned',
          data: xpData || [320, 480, 610, 850, 1100, 1420, 1310],
          borderColor: '#10B981',
          backgroundColor: 'rgba(16, 185, 129, 0.06)',
          borderWidth: 1.75,
          fill: true,
          tension: 0.25,
          pointBackgroundColor: '#10B981',
          pointBorderColor: '#111113',
          pointBorderWidth: 1.5,
          pointRadius: 3
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          labels: {
            color: '#A1A1AA',
            font: { family: "'Inter', sans-serif", size: 12 },
            boxWidth: 10,
            usePointStyle: true
          }
        },
        tooltip: {
          backgroundColor: '#18181B',
          titleColor: '#FAFAFA',
          bodyColor: '#A1A1AA',
          borderColor: '#27272A',
          borderWidth: 1,
          padding: 10,
          cornerRadius: 6
        }
      },
      scales: {
        x: {
          grid: { color: '#27272A', drawBorder: false },
          ticks: { color: '#71717A', font: { family: "'JetBrains Mono', monospace", size: 11 } }
        },
        y: {
          grid: { color: '#27272A', drawBorder: false },
          ticks: { color: '#71717A', font: { family: "'JetBrains Mono', monospace", size: 11 } }
        }
      }
    }
  });
}
