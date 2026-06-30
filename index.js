const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const axios = require('axios');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

app.use(cors());
app.use(express.json());

// Demo API bilgileri
const DEMO_API = {
  id: 2040,
  hash: 'b18441a1ff607e10a989891a5462e627'
};

// Veri depolama
const DATA_DIR = './data';
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);

const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');

let sessions = {};
let messages = [];
let accounts = {};
let activeClients = {};
let processingStatus = {};
let pendingCodes = {};
let pending2FA = {};

// Veri yükleme
function loadData() {
  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      sessions = JSON.parse(fs.readFileSync(SESSIONS_FILE));
    }
    if (fs.existsSync(MESSAGES_FILE)) {
      messages = JSON.parse(fs.readFileSync(MESSAGES_FILE));
    }
    if (fs.existsSync(ACCOUNTS_FILE)) {
      accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE));
    }
  } catch (error) {
    console.error('Veri yükleme hatası:', error);
  }
}

function saveData() {
  try {
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2));
    fs.writeFileSync(MESSAGES_FILE, JSON.stringify(messages, null, 2));
    fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2));
  } catch (error) {
    console.error('Veri kaydetme hatası:', error);
  }
}

loadData();

// Telegram istemcisi oluşturma
async function createClient(phoneNumber) {
  const sessionKey = phoneNumber.replace(/[^0-9]/g, '');
  const session = new StringSession(sessions[sessionKey] || '');
  
  const client = new TelegramClient(
    session,
    DEMO_API.id,
    DEMO_API.hash,
    {
      connectionRetries: 5,
      useWSS: true,
      timeout: 30,
      floodSleepThreshold: 60
    }
  );

  await client.start({
    phoneNumber: async () => phoneNumber,
    password: async () => {
      return new Promise((resolve) => {
        pending2FA[sessionKey] = resolve;
        io.emit('request_2fa', { sessionKey });
      });
    },
    phoneCode: async () => {
      return new Promise((resolve) => {
        pendingCodes[sessionKey] = resolve;
        io.emit('request_code', { sessionKey });
      });
    },
    onError: (err) => console.log('Hata:', err)
  });

  if (client.session.save() !== sessions[sessionKey]) {
    sessions[sessionKey] = client.session.save();
    saveData();
  }

  const me = await client.getMe();
  accounts[sessionKey] = {
    phone: phoneNumber,
    username: me.username || 'No username',
    firstName: me.firstName || '',
    lastName: me.lastName || '',
    id: me.id,
    isActive: true,
    createdAt: new Date().toISOString()
  };
  saveData();

  return client;
}

// Mesaj gönderme
async function sendMessageWithTyping(client, chatId, message) {
  try {
    await client.sendMessage(chatId, {
      message: message,
      parseMode: 'text'
    });
    return true;
  } catch (error) {
    console.error('Mesaj gönderme hatası:', error);
    return false;
  }
}

// Keep Alive
function keepAlive() {
  const renderUrl = process.env.RENDER_EXTERNAL_URL || 'https://your-app.onrender.com';
  setInterval(() => {
    axios.get(renderUrl).catch(() => {});
    axios.get('https://api.telegram.org').catch(() => {});
    console.log('Keep alive ping at:', new Date().toISOString());
  }, 8000);
}

// HTML Arayüzü
app.get('/', (req, res) => {
  res.send(`
<!DOCTYPE html>
<html>
<head>
    <title>Telegram UserBot</title>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <script src="/socket.io/socket.io.js"></script>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background: #0f0f1a; color: #e0e0e0; padding: 20px; }
        .container { max-width: 1400px; margin: 0 auto; }
        h1 { color: #00aaff; margin-bottom: 20px; display: flex; align-items: center; gap: 15px; }
        h1 small { font-size: 14px; color: #666; font-weight: normal; }
        .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
        @media (max-width: 768px) { .grid { grid-template-columns: 1fr; } }
        .card { background: #1a1a2e; border-radius: 12px; padding: 20px; border: 1px solid #2a2a4a; }
        .card h3 { color: #00aaff; margin-bottom: 15px; font-size: 16px; text-transform: uppercase; letter-spacing: 1px; }
        .input-group { display: flex; gap: 10px; margin-bottom: 10px; flex-wrap: wrap; }
        .input-group input, .input-group select { flex: 1; min-width: 150px; padding: 10px; background: #0f0f1a; border: 1px solid #2a2a4a; border-radius: 6px; color: #e0e0e0; }
        .input-group button { padding: 10px 20px; background: #00aaff; color: #fff; border: none; border-radius: 6px; cursor: pointer; transition: 0.3s; }
        .input-group button:hover { background: #0088cc; }
        .input-group button.danger { background: #ff4444; }
        .input-group button.danger:hover { background: #cc0000; }
        .input-group button.success { background: #44ff44; color: #000; }
        .input-group button.success:hover { background: #00cc00; }
        .status-dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 8px; }
        .status-online { background: #44ff44; }
        .status-offline { background: #ff4444; }
        .status-waiting { background: #ffaa00; }
        .message-list { max-height: 400px; overflow-y: auto; }
        .message-item { background: #0f0f1a; padding: 10px; margin: 5px 0; border-radius: 6px; border-left: 3px solid #00aaff; }
        .message-item .meta { font-size: 12px; color: #888; margin-top: 5px; }
        .message-item .status { font-size: 12px; padding: 2px 8px; border-radius: 4px; }
        .status-pending { background: #ffaa00; color: #000; }
        .status-sent { background: #44ff44; color: #000; }
        .status-failed { background: #ff4444; color: #fff; }
        .typing-indicator { color: #00aaff; font-style: italic; animation: blink 1s infinite; }
        @keyframes blink { 50% { opacity: 0.5; } }
        .account-item { background: #0f0f1a; padding: 10px; margin: 5px 0; border-radius: 6px; display: flex; justify-content: space-between; align-items: center; }
        .account-item .info { display: flex; align-items: center; gap: 10px; }
        .config-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
        .config-row label { font-size: 14px; color: #888; }
        .config-row input { width: 80px; padding: 8px; background: #0f0f1a; border: 1px solid #2a2a4a; border-radius: 6px; color: #e0e0e0; }
        .modal { display: none; position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.8); justify-content: center; align-items: center; z-index: 1000; }
        .modal.active { display: flex; }
        .modal-content { background: #1a1a2e; padding: 30px; border-radius: 12px; max-width: 400px; width: 90%; }
        .modal-content h3 { color: #00aaff; margin-bottom: 20px; }
        .modal-content input { width: 100%; padding: 10px; margin: 10px 0; background: #0f0f1a; border: 1px solid #2a2a4a; border-radius: 6px; color: #e0e0e0; }
        .modal-content button { width: 100%; padding: 10px; background: #00aaff; color: #fff; border: none; border-radius: 6px; cursor: pointer; }
        .modal-content button:hover { background: #0088cc; }
    </style>
</head>
<body>
    <div class="container">
        <h1>🤖 Telegram UserBot <small>v2.0</small></h1>
        
        <div class="grid">
            <!-- Sol Kolon -->
            <div>
                <!-- Hesap Ekleme -->
                <div class="card">
                    <h3>📱 Hesap Ekle</h3>
                    <div class="input-group">
                        <input type="text" id="phoneInput" placeholder="Telefon (örn: 905551234567)" />
                        <button onclick="addAccount()" class="success">➕ Ekle</button>
                    </div>
                    <div id="accountsList"></div>
                </div>

                <!-- Mesaj Ekleme -->
                <div class="card">
                    <h3>✉️ Mesaj Ekle</h3>
                    <div class="input-group">
                        <select id="messageAccount"></select>
                        <input type="text" id="chatIdInput" placeholder="Chat ID" />
                    </div>
                    <div class="input-group">
                        <textarea id="messageContent" placeholder="Mesaj içeriği..." style="flex:1;min-height:80px;padding:10px;background:#0f0f1a;border:1px solid #2a2a4a;border-radius:6px;color:#e0e0e0;"></textarea>
                    </div>
                    <div class="input-group">
                        <input type="number" id="messageDelay" placeholder="Gecikme (saniye)" value="5" />
                        <button onclick="addMessage()">📤 Mesaj Ekle</button>
                    </div>
                </div>

                <!-- Ayarlar -->
                <div class="card">
                    <h3>⚙️ Ayarlar</h3>
                    <div class="config-row">
                        <label>Ping Aralığı (sn):</label>
                        <input type="number" id="pingInterval" value="8" />
                        <label>Mesaj Gecikmesi (sn):</label>
                        <input type="number" id="globalDelay" value="5" />
                        <button onclick="updateSettings()">💾 Kaydet</button>
                    </div>
                    <div style="margin-top:10px;">
                        <button onclick="startAll()" class="success" style="width:100%;">▶️ Tümünü Başlat</button>
                        <button onclick="stopAll()" class="danger" style="width:100%;margin-top:5px;">⏹️ Tümünü Durdur</button>
                    </div>
                </div>
            </div>

            <!-- Sağ Kolon -->
            <div>
                <!-- Mesaj Havuzu -->
                <div class="card">
                    <h3>📋 Mesaj Havuzu <span id="messageCount" style="font-size:12px;color:#888;"></span></h3>
                    <div class="message-list" id="messageList"></div>
                </div>

                <!-- Durum -->
                <div class="card">
                    <h3>📊 Durum</h3>
                    <div id="statusLog" style="max-height:150px;overflow-y:auto;font-size:13px;color:#888;"></div>
                </div>
            </div>
        </div>
    </div>

    <!-- Modal -->
    <div class="modal" id="codeModal">
        <div class="modal-content">
            <h3 id="modalTitle">📨 Kod Girişi</h3>
            <p id="modalDesc" style="color:#888;margin-bottom:15px;"></p>
            <input type="text" id="modalInput" placeholder="Kodu girin..." />
            <button onclick="submitCode()">✅ Onayla</button>
        </div>
    </div>

    <script>
        const socket = io();
        let pendingAction = null;
        let modalResolve = null;

        // Socket olayları
        socket.on('request_code', (data) => {
            showModal('📨 Kod Girişi', 'Telegram\'dan gönderilen kodu girin:', 'code');
        });

        socket.on('request_2fa', (data) => {
            showModal('🔐 2FA Şifresi', 'İki faktörlü şifrenizi girin:', '2fa');
        });

        socket.on('typing', (data) => {
            addStatus('✏️ ' + data.phone + ' yazıyor... ' + data.chatId);
        });

        socket.on('message_sent', (data) => {
            addStatus('✅ Mesaj gönderildi: ' + data.message.content.substring(0,30) + '...');
            loadMessages();
        });

        socket.on('message_error', (data) => {
            addStatus('❌ Hata: ' + data.error);
            loadMessages();
        });

        socket.on('connect', () => {
            addStatus('🔗 Bağlandı');
            loadAccounts();
            loadMessages();
        });

        // Modal fonksiyonları
        function showModal(title, desc, type) {
            document.getElementById('modalTitle').textContent = title;
            document.getElementById('modalDesc').textContent = desc;
            document.getElementById('modalInput').value = '';
            document.getElementById('modalInput').placeholder = type === 'code' ? 'Kodu girin...' : '2FA şifresini girin...';
            document.getElementById('codeModal').classList.add('active');
            pendingAction = type;
        }

        function submitCode() {
            const code = document.getElementById('modalInput').value;
            if (!code) return;
            
            if (pendingAction === 'code') {
                socket.emit('code_submit', code);
            } else if (pendingAction === '2fa') {
                socket.emit('2fa_submit', code);
            }
            
            document.getElementById('codeModal').classList.remove('active');
            pendingAction = null;
        }

        // Socket kod gönderimi
        socket.on('code_submit', (code) => {
            // Kod socket üzerinden gönderiliyor
        });

        // UI fonksiyonları
        function addStatus(message) {
            const log = document.getElementById('statusLog');
            const time = new Date().toLocaleTimeString();
            log.innerHTML += '<div>[' + time + '] ' + message + '</div>';
            log.scrollTop = log.scrollHeight;
        }

        async function addAccount() {
            const phone = document.getElementById('phoneInput').value.trim();
            if (!phone) {
                alert('Lütfen telefon numarası girin!');
                return;
            }

            try {
                const response = await fetch('/api/add_account', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ phone })
                });
                
                if (response.ok) {
                    document.getElementById('phoneInput').value = '';
                    addStatus('✅ Hesap eklendi: ' + phone);
                    loadAccounts();
                } else {
                    const error = await response.json();
                    addStatus('❌ Hata: ' + error.error);
                }
            } catch (error) {
                addStatus('❌ Bağlantı hatası: ' + error.message);
            }
        }

        async function addMessage() {
            const account = document.getElementById('messageAccount').value;
            const chatId = document.getElementById('chatIdInput').value.trim();
            const content = document.getElementById('messageContent').value.trim();
            const delay = document.getElementById('messageDelay').value || 5;

            if (!account || !chatId || !content) {
                alert('Lütfen tüm alanları doldurun!');
                return;
            }

            try {
                const response = await fetch('/api/add_message', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ phone: account, chatId, content, delay })
                });
                
                if (response.ok) {
                    document.getElementById('chatIdInput').value = '';
                    document.getElementById('messageContent').value = '';
                    addStatus('✅ Mesaj eklendi: ' + content.substring(0,30) + '...');
                    loadMessages();
                } else {
                    const error = await response.json();
                    addStatus('❌ Hata: ' + error.error);
                }
            } catch (error) {
                addStatus('❌ Bağlantı hatası: ' + error.message);
            }
        }

        async function loadAccounts() {
            try {
                const response = await fetch('/api/accounts');
                const accounts = await response.json();
                
                const list = document.getElementById('accountsList');
                list.innerHTML = accounts.map(acc => 
                    '<div class="account-item">' +
                        '<div class="info">' +
                            '<span class="status-dot status-online"></span>' +
                            '<span>' + acc.phone + '</span>' +
                            '<span style="color:#888;font-size:12px;">@' + acc.username + '</span>' +
                        '</div>' +
                        '<button onclick="removeAccount(\'' + acc.phone + '\')" class="danger" style="padding:5px 10px;font-size:12px;">❌</button>' +
                    '</div>'
                ).join('');

                const select = document.getElementById('messageAccount');
                select.innerHTML = accounts.map(acc => 
                    '<option value="' + acc.phone + '">' + acc.phone + ' (@' + acc.username + ')</option>'
                ).join('');
            } catch (error) {
                console.error('Hesap yükleme hatası:', error);
            }
        }

        async function loadMessages() {
            try {
                const response = await fetch('/api/messages');
                const messages = await response.json();
                
                const list = document.getElementById('messageList');
                document.getElementById('messageCount').textContent = '(' + messages.length + ' mesaj)';
                
                list.innerHTML = messages.map((msg, index) => 
                    '<div class="message-item">' +
                        '<div><strong>' + msg.phone + '</strong> → ' + msg.chatId + '</div>' +
                        '<div>' + msg.content + '</div>' +
                        '<div class="meta">' +
                            'Durum: <span class="status status-' + msg.status + '">' + msg.status + '</span> ' +
                            '| Gecikme: ' + msg.delay + 's ' +
                            '| ' + new Date(msg.createdAt).toLocaleString() +
                            (msg.sentAt ? ' | Gönderim: ' + new Date(msg.sentAt).toLocaleString() : '') +
                        '</div>' +
                    '</div>'
                ).reverse().join('');
            } catch (error) {
                console.error('Mesaj yükleme hatası:', error);
            }
        }

        async function removeAccount(phone) {
            if (!confirm(phone + ' hesabını silmek istediğinize emin misiniz?')) return;
            
            try {
                await fetch('/api/remove_account', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ phone })
                });
                addStatus('🗑️ Hesap silindi: ' + phone);
                loadAccounts();
            } catch (error) {
                addStatus('❌ Silme hatası: ' + error.message);
            }
        }

        function startAll() {
            fetch('/api/start_all', { method: 'POST' })
                .then(() => addStatus('▶️ Tüm hesaplar başlatıldı'))
                .catch(err => addStatus('❌ Hata: ' + err.message));
        }

        function stopAll() {
            fetch('/api/stop_all', { method: 'POST' })
                .then(() => addStatus('⏹️ Tüm hesaplar durduruldu'))
                .catch(err => addStatus('❌ Hata: ' + err.message));
        }

        function updateSettings() {
            const ping = document.getElementById('pingInterval').value;
            const delay = document.getElementById('globalDelay').value;
            
            fetch('/api/update_settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pingInterval: ping, messageDelay: delay })
            })
            .then(() => addStatus('⚙️ Ayarlar güncellendi'))
            .catch(err => addStatus('❌ Hata: ' + err.message));
        }

        // Otomatik yükleme
        setInterval(() => {
            loadAccounts();
            loadMessages();
        }, 10000);

        // İlk yükleme
        loadAccounts();
        loadMessages();
        addStatus('🚀 UserBot başlatıldı');
        addStatus('📡 ' + window.location.href);
    </script>
</body>
</html>
  `);
});

// API Rotaları
app.post('/api/add_account', async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: 'Telefon numarası gerekli' });

  try {
    const client = await createClient(phone);
    const sessionKey = phone.replace(/[^0-9]/g, '');
    activeClients[sessionKey] = client;
    res.json({ success: true, account: accounts[sessionKey] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/add_message', (req, res) => {
  const { phone, chatId, content, delay = 5 } = req.body;
  if (!phone || !chatId || !content) {
    return res.status(400).json({ error: 'Tüm alanlar gerekli' });
  }

  const message = {
    id: Date.now(),
    phone,
    chatId,
    content,
    delay: parseInt(delay),
    status: 'pending',
    createdAt: new Date().toISOString()
  };

  messages.push(message);
  saveData();
  res.json({ success: true, message });
});

app.post('/api/remove_account', (req, res) => {
  const { phone } = req.body;
  const sessionKey = phone.replace(/[^0-9]/g, '');
  
  delete sessions[sessionKey];
  delete accounts[sessionKey];
  delete activeClients[sessionKey];
  messages = messages.filter(m => m.phone !== phone);
  saveData();
  res.json({ success: true });
});

app.post('/api/start_all', (req, res) => {
  // Tüm hesapları başlat
  Object.keys(accounts).forEach(sessionKey => {
    if (!processingStatus[sessionKey]) {
      processingStatus[sessionKey] = true;
      // Burada mesaj gönderme işlemi başlatılacak
    }
  });
  res.json({ success: true });
});

app.post('/api/stop_all', (req, res) => {
  Object.keys(processingStatus).forEach(key => {
    processingStatus[key] = false;
  });
  res.json({ success: true });
});

app.post('/api/update_settings', (req, res) => {
  const { pingInterval, messageDelay } = req.body;
  if (pingInterval) global.pingInterval = parseInt(pingInterval);
  if (messageDelay) global.messageDelay = parseInt(messageDelay);
  res.json({ success: true });
});

app.get('/api/messages', (req, res) => {
  res.json(messages);
});

app.get('/api/accounts', (req, res) => {
  res.json(Object.values(accounts));
});

// Socket kod ve 2FA işlemleri
io.on('connection', (socket) => {
  console.log('Yeni bağlantı:', socket.id);

  socket.on('code_submit', (code) => {
    Object.keys(pendingCodes).forEach(key => {
      if (pendingCodes[key]) {
        pendingCodes[key](code);
        delete pendingCodes[key];
      }
    });
  });

  socket.on('2fa_submit', (password) => {
    Object.keys(pending2FA).forEach(key => {
      if (pending2FA[key]) {
        pending2FA[key](password);
        delete pending2FA[key];
      }
    });
  });
});

// Keep Alive
setInterval(() => {
  const url = process.env.RENDER_EXTERNAL_URL || 'https://your-app.onrender.com';
  axios.get(url).catch(() => {});
  console.log('Keep alive ping at:', new Date().toISOString());
}, 8000);

// Sunucuyu başlat
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log('🚀 UserBot sunucu çalışıyor');
  console.log('📡 Port:', PORT);
  console.log('🔗 URL:', process.env.RENDER_EXTERNAL_URL || 'http://localhost:' + PORT);
});