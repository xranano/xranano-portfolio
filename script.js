const html = document.documentElement;

function closePopup(popup) {
    if (!popup) {
        return;
    }

    popup.classList.remove('show');
    setTimeout(() => {
        popup.style.display = 'none';
    }, 250);
}

document.addEventListener('DOMContentLoaded', () => {
    html.classList.remove('dark');
    html.classList.add('light');

    const revealObserver = new IntersectionObserver(
        (entries) => {
            entries.forEach(entry => {
                if (entry.isIntersecting) {
                    entry.target.classList.add('in-view');
                    revealObserver.unobserve(entry.target);
                }
            });
        },
        { threshold: 0.08, rootMargin: '0px 0px -40px 0px' }
    );

    document.querySelectorAll('.reveal').forEach(el => revealObserver.observe(el));

    // Generate contribution heatmap — defer so layout is ready
    requestAnimationFrame(() => {
        const heatmap = document.querySelector('.heatmap');
        if (!heatmap) return;
        const cellSize = 13 + 3; // width + gap
        const cols = Math.max(10, Math.floor(heatmap.offsetWidth / cellSize));
        const total = cols * 6;
        const levels = [
            { bg: 'rgba(226,232,240,0.07)', weight: 45 },
            { bg: 'rgba(16,185,129,0.18)', weight: 22 },
            { bg: 'rgba(16,185,129,0.38)', weight: 16 },
            { bg: 'rgba(16,185,129,0.62)', weight: 10 },
            { bg: 'rgba(16,185,129,0.88)', weight:  5 },
            { bg: 'rgba(255,224,240,0.50)', weight:  2 },
        ];
        const pool = levels.flatMap(l => Array(l.weight).fill(l.bg));
        heatmap.innerHTML = '';
        for (let i = 0; i < total; i++) {
            const span = document.createElement('span');
            span.style.background = pool[Math.floor(Math.random() * pool.length)];
            heatmap.appendChild(span);
        }
    });

    const categoryBtns = document.querySelectorAll('.category-btn');
    const projectCards = document.querySelectorAll('.project-card');

    categoryBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            categoryBtns.forEach(button => button.classList.remove('active'));
            btn.classList.add('active');

            const selected = btn.dataset.category;
            projectCards.forEach(card => {
                card.classList.toggle(
                    'hidden',
                    selected !== 'all' && card.dataset.category !== selected
                );
            });
        });
    });

    document.querySelectorAll('.work-card').forEach(card => {
        card.addEventListener('click', () => {
            const popup = document.getElementById(card.dataset.popup);

            if (!popup) {
                return;
            }

            popup.style.display = 'block';
            requestAnimationFrame(() => popup.classList.add('show'));

            const closeButton = popup.querySelector('.close-popup');
            if (closeButton) {
                closeButton.focus();
            }
        });
    });

    document.querySelectorAll('.close-popup').forEach(button => {
        button.addEventListener('click', () => closePopup(button.closest('.popup')));
    });
});

window.addEventListener('click', event => {
    if (event.target.classList.contains('popup')) {
        closePopup(event.target);
    }
});

window.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
        document.querySelectorAll('.popup.show').forEach(closePopup);
    }
});

