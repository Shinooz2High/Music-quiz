// =============================================================================
// 🎵 Music Quiz Game — Server Backend
// =============================================================================
// Server Node.js cho trò chơi đố nhạc nhiều người chơi thời gian thực.
// Sử dụng Express, Socket.IO, Multer và QRCode.
// =============================================================================

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const QRCode = require('qrcode');

/**
 * Tìm địa chỉ IP nội bộ (LAN IPv4) tốt nhất của máy tính
 * Ưu tiên Wi-Fi hoặc Ethernet để điện thoại quét mã QR có thể truy cập được
 */
function getLanIpAddress() {
  const interfaces = os.networkInterfaces();
  const preferredNames = ['wi-fi', 'wifi', 'ethernet', 'eth', 'wlan', 'en0', 'en1', 'wlan0'];
  for (const pref of preferredNames) {
    for (const name of Object.keys(interfaces)) {
      if (name.toLowerCase().includes(pref)) {
        for (const iface of interfaces[name]) {
          if (iface.family === 'IPv4' && !iface.internal) return iface.address;
        }
      }
    }
  }
  for (const name of Object.keys(interfaces)) {
    if (name.toLowerCase().includes('vpn') || name.toLowerCase().includes('radmin') || name.toLowerCase().includes('virtual')) continue;
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return 'localhost';
}

// =============================================================================
// Khởi tạo ứng dụng
// =============================================================================

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  maxHttpBufferSize: 20 * 1024 * 1024, // 20MB cho Socket.IO
});

const PORT = process.env.PORT || 3000;

// Lưu trữ phòng chơi: Map(roomCode → roomObject)
const rooms = new Map();

// =============================================================================
// Cấu hình Multer — Upload file âm thanh
// =============================================================================

// Đảm bảo thư mục uploads tồn tại
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Cấu hình lưu trữ: tạo tên file duy nhất để tránh xung đột
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    // Tạo tên file duy nhất: timestamp + random + extension gốc
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname);
    cb(null, uniqueSuffix + ext);
  },
});

// Bộ lọc file: chấp nhận các định dạng âm thanh hợp lệ
const ALLOWED_EXTENSIONS = ['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.webm', '.flac'];

const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ALLOWED_EXTENSIONS.includes(ext)) {
    cb(null, true);
  } else {
    cb(new Error(`Định dạng file không được hỗ trợ: ${ext}. Chấp nhận: ${ALLOWED_EXTENSIONS.join(', ')}`), false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 25 * 1024 * 1024 }, // Giới hạn 25MB mỗi file
});

// =============================================================================
// Phục vụ file tĩnh
// =============================================================================

// Phục vụ giao diện người dùng từ thư mục public/ với Cache-Control tối ưu cho 150+ học sinh
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (/\.(mp4|jpg|jpeg|png|webp|css|js|mp3|wav|ogg|m4a)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
  },
}));

// Phục vụ file âm thanh đã upload
app.use('/uploads', express.static(uploadsDir));

// Middleware phân tích JSON
app.use(express.json());

// =============================================================================
// REST API Endpoints
// =============================================================================

/**
 * POST /api/upload
 * Upload 1 hoặc nhiều file âm thanh cùng lúc.
 * Chấp nhận: multipart/form-data với field 'audio' (single hoặc multiple) hoặc bất kỳ field nào.
 * Trả về: { fileName, originalName, url, files: [...] }
 */
app.post('/api/upload', (req, res) => {
  upload.any()(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'File quá lớn. Giới hạn tối đa 25MB mỗi file.' });
      }
      return res.status(400).json({ error: `Lỗi upload: ${err.message}` });
    } else if (err) {
      return res.status(400).json({ error: err.message });
    }

    const files = req.files || (req.file ? [req.file] : []);
    if (!files || files.length === 0) {
      return res.status(400).json({ error: 'Không tìm thấy file âm thanh. Vui lòng chọn file để upload.' });
    }

    const processedFiles = files.map((file) => {
      // Sửa lỗi phông chữ / mojibake khi Multer giải mã header utf-8 theo chuẩn latin1
      let cleanOriginalName = file.originalname || '';
      try {
        let isAlreadyUnicode = false;
        for (let i = 0; i < cleanOriginalName.length; i++) {
          if (cleanOriginalName.charCodeAt(i) > 255) {
            isAlreadyUnicode = true;
            break;
          }
        }
        if (!isAlreadyUnicode) {
          const fixed = Buffer.from(cleanOriginalName, 'latin1').toString('utf8');
          if (fixed !== cleanOriginalName && !fixed.includes('\uFFFD')) {
            cleanOriginalName = fixed;
          }
        }
      } catch (e) {}

      return {
        fileName: file.filename,
        originalName: cleanOriginalName,
        url: `/uploads/${file.filename}`,
      };
    });

    // Trả về cả định dạng đơn (tương thích ngược) và mảng files
    res.json({
      success: true,
      count: processedFiles.length,
      fileName: processedFiles[0].fileName,
      originalName: processedFiles[0].originalName,
      url: processedFiles[0].url,
      files: processedFiles,
    });
  });
});

/**
 * GET /api/qrcode/:roomCode
 * Tạo mã QR cho URL tham gia phòng.
 * Trả về: { qrCode (data URL), url }
 */
app.get('/api/qrcode/:roomCode', async (req, res) => {
  try {
    const { roomCode } = req.params;

    // Xây dựng URL tham gia dựa trên request (hỗ trợ reverse proxy / Cloudflare)
    const protocol = (req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim();
    let host = (req.get('x-public-host') || req.get('x-forwarded-host') || req.get('host') || `localhost:${PORT}`).split(',')[0].trim();

    // Nếu host là localhost hoặc 127.0.0.1, chuyển sang IP LAN Wi-Fi để điện thoại quét QR có thể truy cập được
    if (host.startsWith('localhost') || host.startsWith('127.0.0.1')) {
      const lanIp = getLanIpAddress();
      if (lanIp && lanIp !== 'localhost') {
        host = host.replace(/^(localhost|127\.0\.0\.1)/, lanIp);
      }
    }

    const joinUrl = `${protocol}://${host}/?room=${roomCode}`;

    // Tạo QR code dạng data URL: mã đen trên nền trắng tương phản cao để quét dễ dàng
    const qrCodeDataUrl = await QRCode.toDataURL(joinUrl, {
      color: {
        dark: '#000000',  // Mã QR màu đen
        light: '#FFFFFF', // Nền màu trắng
      },
      width: 256,
      margin: 2,
    });

    res.json({
      qrCode: qrCodeDataUrl,
      url: joinUrl,
    });
  } catch (error) {
    console.error('Lỗi tạo QR code:', error);
    res.status(500).json({ error: 'Không thể tạo mã QR.' });
  }
});

/**
 * Tự động nhận diện và trích xuất CHỈ TÊN BÀI HÁT từ tiêu đề YouTube hoặc tên file nhạc.
 * Loại bỏ tên ca sĩ/kênh, tag [Official MV], [Vietsub], ft./feat., bitrate, downloader prefix...
 */
function extractSongTitleOnly(rawTitle, authorName = '') {
  if (!rawTitle || typeof rawTitle !== 'string') return '';
  let title = rawTitle.trim();
  if (!title) return '';

  // 1. Bỏ đuôi file âm thanh
  title = title.replace(/\.(mp3|wav|ogg|m4a|aac|webm|flac)$/i, '').trim();

  // 2. Bỏ tiền tố các trang tải nhạc
  title = title.replace(/^(?:y2mate\.com|snapsave\.io|ssstik\.io|yt1s\.com|ytmp3[\w.]*|savefrom\.net)\s*[-_–—|:]+\s*/i, '').trim();

  // 3. Bỏ số thứ tự đầu dòng (vd: "01. Tên bài")
  title = title.replace(/^\d{1,2}\.\s+(?=\S)/, '').trim();

  // 4. Bỏ bitrate / yt-dlp video id ở cuối
  title = title.replace(/[_\-\s]*(?:128|192|256|320)\s*kbps$/i, '').replace(/\s*\[[a-zA-Z0-9_-]{11}\]$/, '').trim();

  // 5. Bỏ các tag trong ngoặc ở đầu nếu chứa từ khóa metadata
  const metaWordRe = /(?:mv|m\/?v|official|video|audio|lyric|vietsub|engsub|karaoke|ost|nhạc\s*phim|live|cover|remix|visualizer|performance|teaser|tiktok|hot\s*trend|full|hd|4k|prod|ft|feat)/i;
  title = title.replace(/^[\(\[\{【]([^)\]}】]+)[\)\]}】]\s*/g, (m, inner) => (metaWordRe.test(inner) ? '' : m)).trim();

  // 6. Bỏ các block ngoặc chứa từ khóa metadata ở bất kỳ đâu
  title = title.replace(/[\(\[\{【]\s*(?:official\b|music\s*video|m\/?v\b|audio\b|lyric|lyrics|vietsub|engsub|sub\s*viet|thuyết\s*minh|karaoke|visualizer|visual\b|live\b|performance|special\s*clip|dance\s*practice|choreography|ost\b|nhạc\s*phim|soundtrack|album\b|track\b|ep\b|single\b|prod\.?\b|produced\s*by|ft\.?\b|feat\.?\b|featuring\b|with\b|ver\.?\b|version\b|original\b|4k\b|hd\b|uhd\b|hq\b|lossless|flac|\d{3,4}p\b|19\d\d\b|20\d\d\b|full\b|uncut|extended|radio\s*edit|beat\b|instrumental)[^)\]}】]*[\)\]}】]/gi, '').trim();

  // 7. Bỏ hashtag
  title = title.replace(/#\S+/g, '').trim();

  // 8. Lặp loại bỏ hậu tố metadata sau dấu phân cách (| / - – —) hoặc đứng cuối
  const trailingSepMetaRe = /\s*(?:\||\/|[-–—])\s*(?:official\s*(?:music\s*|lyric\s*)?(?:video|mv|m\/v|audio|visualizer)?|m\/?v|music\s*video|lyric\s*video|lyrics?|audio|visualizer|vietsub(?:\s*\+\s*lyrics?)?|karaoke|ost\b.*|nhạc\s*phim.*|live\s*(?:performance|session)?|special\s*clip|dance\s*practice|prod\.?\s*(?:by\b)?.+|4k|hd)\s*$/i;
  const trailingBareMetaRe = /\s+\b(?:official\s*(?:music\s*)?(?:video|mv|m\/v|audio)|m\/?v|music\s*video|lyric\s*video|visualizer)\s*$/i;
  let prev;
  do {
    prev = title;
    title = title.replace(trailingSepMetaRe, '').replace(trailingBareMetaRe, '').trim();
  } while (title !== prev);

  // 9. Nếu có tên bài đặt trong dấu ngoặc kép (tránh nhầm dấu nháy đơn trong từ như Don't)
  const quotedMatch = title.match(/(?:^|[\s\-|:/])['‘“"«]([^'’”"»]{2,80})['’”"»](?=$|[\s\-|:(\[])/);
  if (quotedMatch) {
    const inside = quotedMatch[1].trim();
    const outside = title.replace(quotedMatch[0], '').trim();
    if (outside.length >= 2) {
      title = inside;
    }
  }

  // 10. Tách Artist - Song Title theo dấu phân cách " - ", " | ", " – ", " — ", " _ "
  const parts = title.split(/\s+(?:\||[-–—]|_)\s+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const isTopic = /-\s*topic$/i.test(authorName || '');
    const cleanAuthor = (authorName || '')
      .replace(/\b(?:official|music|channel|vevo|entertainment|records|label|studio|media|vn|vietnam|band|tv|topic)\b/gi, '')
      .trim();
    const normAuthor = normalizeString(cleanAuthor).replace(/\s+/g, '');

    const matchesAuthor = (seg) => {
      if (!normAuthor || normAuthor.length < 2) return false;
      const strippedSeg = seg.replace(/\s+\b(?:ft\.?|feat\.?|featuring|with|x|×)\b.*$/i, '').trim();
      const normSeg = normalizeString(strippedSeg).replace(/\s+/g, '');
      if (!normSeg || normSeg.length < 2) return false;
      return normAuthor === normSeg || normAuthor.includes(normSeg) || normSeg.includes(normAuthor);
    };

    if (matchesAuthor(parts[0])) {
      title = parts[1];
    } else if (matchesAuthor(parts[parts.length - 1])) {
      title = parts[0];
    } else if (!isTopic) {
      const collabRe = /\s+(?:x|×|&)\s+/i;
      if (collabRe.test(parts[1]) && !collabRe.test(parts[0])) {
        title = parts[0];
      } else {
        title = parts[1];
      }
    }
  }

  // 11. Dọn sạch ft./feat./prod. còn sót và ký tự bao quanh
  title = title
    .replace(/\s+\b(?:ft\.?|feat\.?|featuring|prod\.?\s*(?:by)?)\b.*$/i, '')
    .replace(/^['"“”‘’\s\-|:]+|['"“”‘’\s\-|:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return title || rawTitle.trim();
}

/**
 * GET /api/youtube-info?url=...
 * Lấy tiêu đề và thông tin bài hát từ link YouTube qua oEmbed
 */
app.get('/api/youtube-info', async (req, res) => {
  try {
    let { url } = req.query;
    if (!url) return res.status(400).json({ error: 'Thiếu tham số url.' });
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

    // Gọi YouTube oEmbed
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
    const response = await fetch(oembedUrl);
    if (!response.ok) {
      return res.status(404).json({ error: 'Không tìm thấy video YouTube hoặc video bị chặn nhúng.' });
    }
    const data = await response.json();

    const cleanTitle = extractSongTitleOnly(data.title, data.author_name);

    res.json({
      success: true,
      title: cleanTitle || data.title,
      rawTitle: data.title,
      author: data.author_name,
      thumbnail: data.thumbnail_url
    });
  } catch (err) {
    console.error('Lỗi lấy thông tin YouTube:', err);
    res.status(500).json({ error: 'Không thể lấy thông tin video YouTube.' });
  }
});

// =============================================================================
// Hàm tiện ích
// =============================================================================

/**
 * Tạo mã phòng 6 ký tự ngẫu nhiên.
 * Chỉ dùng các ký tự dễ đọc (loại bỏ 0, O, 1, I để tránh nhầm lẫn).
 */
function generateRoomCode() {
  const EASY_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (let i = 0; i < 6; i++) {
      code += EASY_CHARS.charAt(Math.floor(Math.random() * EASY_CHARS.length));
    }
  } while (rooms.has(code)); // Đảm bảo mã phòng là duy nhất
  return code;
}

/**
 * Chuẩn hoá chuỗi để so sánh đáp án.
 * - Chuyển thành chữ thường
 * - Loại bỏ dấu (diacritics)
 * - Chỉ giữ ký tự chữ-số và khoảng trắng
 * - Cắt khoảng trắng thừa
 */
function normalizeString(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // Loại bỏ combining characters (dấu)
    .replace(/[^a-z0-9\s]/g, '')     // Chỉ giữ chữ-số và khoảng trắng
    .trim()
    .replace(/\s+/g, ' ');           // Gộp khoảng trắng liên tiếp
}

/**
 * Bộ lọc tên thô tục / lăng mạ / chửi thề (tiếng Việt có dấu & không dấu, tiếng Anh, lách luật bằng số/ký tự).
 * Được thiết kế cẩn thận để không chặn nhầm tên học sinh bình thường (vd: Phúc, Long, Đạt, Đức, Đại, Cúc...).
 */
const PROFANE_ACCENTED_RE = /(?:^|[\s_\-.,!?])(?:địt|đụ|đéo|đĩ|lồn|cặc|buồi|chịch|xoạc|phò|súc\s*vật|óc\s*chó|mất\s*dạy|khốn\s*nạn|vô\s*học|chó\s*đẻ|đồ\s*ngu|thằng\s*ngu|con\s*ngu|thằng\s*chó|con\s*chó|đồ\s*chó|con\s*đĩ|đĩ\s*điếm)(?=$|[\s_\-.,!?])/i;

const PROFANE_WORD_SET = new Set([
  // Vietnamese profanity / slang abbreviations
  'dm', 'dcm', 'dkm', 'dmm', 'dcmm', 'dkmm', 'dmmay', 'cmm', 'cmmay', 'cmnr',
  'vl', 'vcl', 'vkl', 'cl', 'clm', 'clmm', 'cc', 'ml', 'sml', 'vloz', 'vlol',
  'dit', 'djt', 'duma', 'dume', 'dima', 'dime', 'duconme', 'ditme', 'djtme',
  'lon', 'loz', 'cac', 'cak', 'cack', 'buoi', 'deo', 'chich', 'chjch', 'xoac',
  'ngu', 'occho', 'sucvat', 'chode', 'condi', 'concho', 'thangcho', 'docho',
  'matday', 'matnet', 'vohoc', 'khonnan', 'dodien', 'thangdien', 'condien',
  'thangngu', 'conngu', 'dongu', 'dongo', 'nguvl', 'nguvcl', 'nguvkl', 'ngucl',
  'oclon', 'occac', 'ocbo', 'cave', 'didiem', 'condiem', 'xamloz', 'xamlon',
  'xamcac', 'nhuclon', 'nhuccac', 'daubuoi', 'daulon', 'cailon', 'caicac',
  'conlon', 'concac', 'conbuoi', 'cailoz', 'conloz', 'bucu', 'bulon', 'liemlon',
  'chetme', 'chetcha', 'chetcu', 'chuithe',
  // English profanity / slurs
  'fuck', 'fuk', 'fck', 'fucker', 'fucking', 'shit', 'shjt', 'bullshit',
  'bitch', 'biatch', 'asshole', 'bastard', 'motherfucker', 'mf', 'dick',
  'dickhead', 'cock', 'pussy', 'cunt', 'whore', 'slut', 'nigga', 'nigger',
  'retard', 'retarded', 'faggot', 'fag', 'stfu', 'gtfo', 'wtf', 'porn',
  'hentai', 'sex', 'sexy', 'xxx', 'penis', 'vagina', 'boobs', 'tits', 'nude',
]);

const PROFANE_SUBSTRING_LIST = [
  // Vietnamese unambiguous multi-char phrases (safe against normal names)
  'ditme', 'djtme', 'ditconme', 'ditmemay', 'ditba', 'ditbo', 'ditcu', 'ditcha',
  'duma', 'dume', 'duconme', 'cailon', 'caicac', 'conlon', 'concac', 'conbuoi',
  'cailoz', 'conloz', 'bucu', 'bulon', 'liemlon', 'xamlon', 'xamloz', 'xamcac',
  'occho', 'oclon', 'occac', 'sucvat', 'condiem', 'didiem', 'matday', 'matnet',
  'vohoc', 'khonnan', 'thangcho', 'concho', 'chode', 'chochet', 'dmmay', 'dkmm',
  'dcmm', 'clmm', 'cmmay', 'nguvl', 'nguvcl', 'nguvkl', 'nhuclon', 'nhuccac',
  'daubuoi', 'daulon', 'chichnhau', 'ditnhau', 'djtnhau', 'lonmemay', 'cacmemay',
  'mecho', 'bocho', 'vloz', 'vlol', 'thangngu', 'conngu', 'dongu', 'thangdien',
  'condien', 'conpho', 'dopho', 'condi', 'dodi',
  // English unambiguous profanity / slurs
  'fuck', 'fck', 'shit', 'bitch', 'asshole', 'bastard', 'motherfucker',
  'dickhead', 'pussy', 'cunt', 'whore', 'slut', 'nigga', 'nigger',
  'retard', 'faggot', 'stfu', 'gtfo', 'porn', 'hentai',
];

function isProfaneName(name) {
  if (!name || typeof name !== 'string') return false;
  const raw = name.trim();
  if (!raw) return false;

  // 1. Kiểm tra trực tiếp tiếng Việt có dấu
  if (PROFANE_ACCENTED_RE.test(raw)) return true;

  // 2. Chuẩn hoá chữ thường, bỏ dấu, chuyển leetspeak (0->o, 1->i, 3->e, 4->a, 5->s, 7->t, @->a, $->s)
  const deLeet = raw
    .toLowerCase()
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[@4]/g, 'a')
    .replace(/[3]/g, 'e')
    .replace(/[1!|]/g, 'i')
    .replace(/[0]/g, 'o')
    .replace(/[$5]/g, 's')
    .replace(/[7]/g, 't')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!deLeet) return false;

  // Gộp ký tự lặp quá mức (vd: "looooon" -> "lon", "fuuuuck" -> "fuck", "diiiit" -> "dit")
  const collapseRepeats = (s) => s.replace(/(.)\1+/g, '$1');
  const words = deLeet.split(' ').filter(Boolean);

  for (const w of words) {
    if (PROFANE_WORD_SET.has(w) || PROFANE_WORD_SET.has(collapseRepeats(w))) {
      return true;
    }
  }

  // 3. Kiểm tra cụm từ dính liền / lách luật bằng dấu chấm, dấu cách (vd: "d.i.t", "c a c", "d m")
  const compact = deLeet.replace(/\s+/g, '');
  const compactCollapsed = collapseRepeats(compact);

  // Nếu toàn bộ tên sau khi bỏ dấu cách chính là 1 từ cấm (vd: "d.i.t", "l o n", "d.m")
  if (PROFANE_WORD_SET.has(compact) || PROFANE_WORD_SET.has(compactCollapsed)) {
    return true;
  }

  // Kiểm tra các cụm từ thô tục không thể nhầm với tên người bình thường
  for (const sub of PROFANE_SUBSTRING_LIST) {
    if (compact.includes(sub) || compactCollapsed.includes(sub)) {
      return true;
    }
  }

  return false;
}

/**
 * Tính khoảng cách Levenshtein giữa hai chuỗi.
 * Sử dụng giải thuật quy hoạch động (DP) chuẩn.
 */
function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;

  // Tạo ma trận (m+1) x (n+1)
  const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));

  // Khởi tạo hàng đầu và cột đầu
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  // Điền ma trận
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1];
      } else {
        dp[i][j] = 1 + Math.min(
          dp[i - 1][j],     // Xoá
          dp[i][j - 1],     // Thêm
          dp[i - 1][j - 1]  // Thay thế
        );
      }
    }
  }

  return dp[m][n];
}

/**
 * So sánh đáp án (fuzzy matching).
 * Trả về true nếu đáp án của người chơi gần đúng với đáp án chính xác.
 *
 * Các tiêu chí:
 * 1. Khớp chính xác sau chuẩn hoá
 * 2. Chuỗi ngắn nằm trong chuỗi dài VÀ tỉ lệ độ dài >= 0.6
 * 3. Khoảng cách Levenshtein / độ dài tối đa <= 0.25
 */
function isAnswerCorrect(playerAnswer, correctAnswer) {
  if (!playerAnswer || !correctAnswer) return false;

  const normPlayer = normalizeString(playerAnswer);
  const normCorrect = normalizeString(correctAnswer);

  if (!normPlayer || !normCorrect) return false;

  // 1. Khớp chính xác sau khi chuẩn hóa chữ thường và bỏ dấu
  if (normPlayer === normCorrect) return true;

  // 2. KHÔNG TÍNH DẤU CÁCH: Bỏ toàn bộ khoảng trắng để so sánh
  const noSpacePlayer = normPlayer.replace(/\s+/g, '');
  const noSpaceCorrect = normCorrect.replace(/\s+/g, '');

  if (noSpacePlayer === noSpaceCorrect) return true;

  // 3. Kiểm tra bao hàm (không tính dấu cách)
  const shorter = noSpacePlayer.length <= noSpaceCorrect.length ? noSpacePlayer : noSpaceCorrect;
  const longer = noSpacePlayer.length > noSpaceCorrect.length ? noSpacePlayer : noSpaceCorrect;
  const ratio = shorter.length / longer.length;

  if (longer.includes(shorter) && ratio >= 0.7) return true;

  // 4. Khoảng cách Levenshtein (cho phép sai sót nhẹ 1-2 ký tự, không tính dấu cách)
  const maxLen = Math.max(noSpacePlayer.length, noSpaceCorrect.length);
  const distance = levenshtein(noSpacePlayer, noSpaceCorrect);

  if (maxLen > 0 && distance / maxLen <= 0.25) return true;

  return false;
}

/**
 * Lấy bảng xếp hạng từ phòng chơi.
 * Sắp xếp theo điểm giảm dần.
 */
function getLeaderboard(room) {
  const leaderboard = [];

  room.players.forEach((player) => {
    leaderboard.push({
      id: player.id,
      name: player.name,
      score: player.score,
      correctAnswers: player.correctAnswers,
      totalAnswers: player.totalAnswers,
      fastestTime: player.fastestTime === Infinity ? null : player.fastestTime,
      accuracy: player.totalAnswers > 0
        ? Math.round((player.correctAnswers / player.totalAnswers) * 100)
        : 0,
    });
  });

  // Sắp xếp theo điểm giảm dần, hòa điểm xét số câu đúng nhiều hơn rồi thời gian nhanh nhất
  leaderboard.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.correctAnswers !== a.correctAnswers) return b.correctAnswers - a.correctAnswers;
    const aTime = a.fastestTime === null ? Infinity : a.fastestTime;
    const bTime = b.fastestTime === null ? Infinity : b.fastestTime;
    return aTime - bTime;
  });
  return leaderboard;
}

/**
 * Danh sách những người trả lời ĐÚNG nhanh nhất trong lượt hiện tại (không tiết lộ đáp án).
 */
function buildFastestCorrectList(room) {
  const fastest = [];
  room.roundAnswers.forEach((answerData, socketId) => {
    if (!answerData.correct) return;
    const player = room.players.get(socketId);
    fastest.push({
      id: player ? player.id : socketId,
      name: player ? player.name : 'Unknown',
      time: answerData.time,
      score: answerData.score,
      isFirst: answerData.isFirst,
    });
  });
  fastest.sort((a, b) => a.time - b.time);
  return fastest;
}

/**
 * Gửi sự kiện chỉ tới Host và các màn hình LED (không gửi xuống điện thoại người chơi).
 */
function emitToDisplaysAndHost(room, eventName, payload) {
  const hostSocket = io.sockets.sockets.get(room.hostSocketId);
  if (hostSocket) {
    hostSocket.emit(eventName, payload);
  }
  if (room.displays && room.displays.size > 0) {
    room.displays.forEach((displayId) => {
      const displaySocket = io.sockets.sockets.get(displayId);
      if (displaySocket) {
        displaySocket.emit(eventName, payload);
      }
    });
  }
}

/**
 * Phát cập nhật bảng xếp hạng trực tiếp và người nhanh nhất câu hiện tại cho LED Display & Host.
 * Có throttle 250ms (leading + trailing) để 150+ học sinh trả lời cùng lúc vẫn mượt trên Render Free.
 */
function emitLiveRoundUpdateNow(room) {
  if (!room || room.currentRound < 0) return;
  room.lastLiveUpdateAt = Date.now();
  emitToDisplaysAndHost(room, 'live-round-update', {
    round: room.currentRound + 1,
    totalRounds: room.songs.length,
    totalAnswered: room.roundAnswers.size,
    totalPlayers: room.players.size,
    leaderboard: getLeaderboard(room),
    fastestCorrect: buildFastestCorrectList(room),
  });
}

function emitLiveRoundUpdate(room, immediate = false) {
  if (!room || room.currentRound < 0) return;
  const now = Date.now();
  const elapsed = now - (room.lastLiveUpdateAt || 0);
  if (immediate || elapsed >= 250) {
    if (room.liveUpdateTimer) {
      clearTimeout(room.liveUpdateTimer);
      room.liveUpdateTimer = null;
    }
    emitLiveRoundUpdateNow(room);
    return;
  }
  if (!room.liveUpdateTimer) {
    room.liveUpdateTimer = setTimeout(() => {
      room.liveUpdateTimer = null;
      if (room.state === 'round_active') {
        emitLiveRoundUpdateNow(room);
      }
    }, Math.max(20, 250 - elapsed));
  }
}

/**
 * Gom nhịp phát danh sách người chơi (throttle 250ms) tránh bão broadcast khi 150 học sinh quét QR cùng lúc.
 */
function broadcastPlayerList(room, eventName, extra = {}) {
  if (!room) return;
  const sendNow = () => {
    room.lastPlayerBroadcastAt = Date.now();
    const playerList = [];
    room.players.forEach((p) => {
      playerList.push({ id: p.id, name: p.name, score: p.score });
    });
    const payload = {
      players: playerList,
      leaderboard: getLeaderboard(room),
      ...(room.pendingPlayerExtra || extra),
    };
    room.pendingPlayerExtra = null;
    io.to(room.code).emit(eventName, payload);
  };

  room.pendingPlayerExtra = { ...(room.pendingPlayerExtra || {}), ...extra };
  const now = Date.now();
  const elapsed = now - (room.lastPlayerBroadcastAt || 0);
  if (elapsed >= 250) {
    if (room.playerListTimer) {
      clearTimeout(room.playerListTimer);
      room.playerListTimer = null;
    }
    sendNow();
    return;
  }
  if (!room.playerListTimer) {
    room.playerListTimer = setTimeout(() => {
      room.playerListTimer = null;
      if (rooms.has(room.code)) {
        sendNow();
      }
    }, Math.max(20, 250 - elapsed));
  }
}

function clearRoomTimers(room, includeBroadcastTimers = false) {
  if (!room) return;
  if (room.roundTimer) {
    clearTimeout(room.roundTimer);
    room.roundTimer = null;
  }
  if (room.autoEndTimer) {
    clearTimeout(room.autoEndTimer);
    room.autoEndTimer = null;
  }
  if (includeBroadcastTimers) {
    if (room.liveUpdateTimer) {
      clearTimeout(room.liveUpdateTimer);
      room.liveUpdateTimer = null;
    }
    if (room.playerListTimer) {
      clearTimeout(room.playerListTimer);
      room.playerListTimer = null;
    }
  }
}

/**
 * Tạo payload kết quả lượt chơi (dùng chung cho endRound, re-emit và late-join sync).
 */
function buildRoundEndPayload(room) {
  const results = [];
  room.roundAnswers.forEach((answerData, socketId) => {
    const player = room.players.get(socketId);
    results.push({
      id: player ? player.id : socketId,
      playerId: player ? player.id : socketId,
      name: player ? player.name : 'Unknown',
      playerName: player ? player.name : 'Unknown',
      answered: true,
      answer: answerData.answer,
      correct: answerData.correct,
      time: answerData.time,
      score: answerData.score,
      isFirst: answerData.isFirst,
    });
  });

  room.players.forEach((player, socketId) => {
    if (!room.roundAnswers.has(socketId)) {
      results.push({
        id: player.id,
        playerId: player.id,
        name: player.name,
        playerName: player.name,
        answered: false,
        answer: null,
        correct: false,
        time: null,
        score: 0,
        isFirst: false,
      });
    }
  });

  results.sort((a, b) => {
    if (a.correct && !b.correct) return -1;
    if (!a.correct && b.correct) return 1;
    if (a.time === null && b.time === null) return 0;
    if (a.time === null) return 1;
    if (b.time === null) return -1;
    return a.time - b.time;
  });

  const currentSong = room.songs[room.currentRound];
  const correctAnswer = currentSong ? currentSong.title : '';

  return {
    round: room.currentRound + 1,
    totalRounds: room.songs.length,
    correctAnswer,
    results,
    leaderboard: getLeaderboard(room),
  };
}

/**
 * Kết thúc lượt chơi (round).
 * Gửi kết quả lượt và bảng xếp hạng cho tất cả người trong phòng.
 */
function endRound(room) {
  if (!room || room.state !== 'round_active') return;

  // Cập nhật trạng thái
  room.state = 'round_ended';

  // Xoá timer nếu còn
  clearRoomTimers(room);

  // Phát sự kiện kết quả lượt cho cả phòng
  io.to(room.code).emit('round-end', buildRoundEndPayload(room));
}

/**
 * Kết thúc trò chơi.
 * Gửi bảng xếp hạng cuối cùng cho tất cả người trong phòng.
 */
function endGame(room) {
  if (!room || room.state === 'game_over') return;
  room.state = 'game_over';

  // Xoá timer nếu còn
  clearRoomTimers(room);

  // Phát sự kiện kết thúc game cho cả phòng
  io.to(room.code).emit('game-over', {
    leaderboard: getLeaderboard(room),
    totalRounds: room.songs.length,
  });
}

/**
 * Dọn dẹp file đã upload của phòng.
 * Xoá tất cả file âm thanh liên quan khi phòng bị đóng.
 */
function cleanupRoomFiles(room) {
  if (!room.songs || room.songs.length === 0) return;

  room.songs.forEach((song) => {
    if (song.fileName) {
      const filePath = path.join(uploadsDir, song.fileName);
      fs.unlink(filePath, (err) => {
        if (err && err.code !== 'ENOENT') {
          console.error(`Lỗi xoá file ${filePath}:`, err.message);
        }
      });
    }
  });
}

// =============================================================================
// Socket.IO — Xử lý kết nối thời gian thực
// =============================================================================

io.on('connection', (socket) => {
  console.log(`Client connected: ${socket.id}`);

  // ---------------------------------------------------------------------------
  // 1. create-room — Tạo phòng chơi mới
  // ---------------------------------------------------------------------------
  socket.on('create-room', (callback) => {
    const roomCode = generateRoomCode();

    // Tạo đối tượng phòng
    const room = {
      code: roomCode,
      hostSocketId: socket.id,
      players: new Map(),
      displays: new Set(),
      songs: [],
      state: 'lobby',
      currentRound: -1,
      roundStartTime: 0,
      roundAnswers: new Map(),
      roundTimer: null,
      autoEndTimer: null,
      roundDuration: 30,
      winnerFound: false,
      theme: 'christmas',
      bgBlur: 17,
    };

    // Lưu phòng vào bộ nhớ
    rooms.set(roomCode, room);

    // Socket tham gia room channel và đánh dấu là host
    socket.join(roomCode);
    socket.roomCode = roomCode;
    socket.isHost = true;
    socket.isDisplay = false;

    console.log(`Phòng ${roomCode} được tạo bởi ${socket.id}`);

    if (typeof callback === 'function') {
      callback({ success: true, roomCode });
    }
  });

  // ---------------------------------------------------------------------------
  // 1b. join-display — Màn hình LED phụ (Extend Display) đồng bộ theo phòng
  // ---------------------------------------------------------------------------
  socket.on('join-display', (data, callback) => {
    const { roomCode } = data || {};
    const normalizedCode = (roomCode || '').trim().toUpperCase();
    const room = rooms.get(normalizedCode);
    if (!room) {
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Phòng không tồn tại hoặc đã đóng.' });
      }
      return;
    }

    if (!room.displays) {
      room.displays = new Set();
    }
    room.displays.add(socket.id);

    socket.join(normalizedCode);
    socket.roomCode = normalizedCode;
    socket.isHost = false;
    socket.isDisplay = true;

    const playerList = [];
    room.players.forEach((p) => {
      playerList.push({ id: p.id, name: p.name, score: p.score });
    });

    const leaderboard = getLeaderboard(room);
    let syncData = {
      totalRounds: room.songs.length,
      players: playerList,
      leaderboard,
    };

    if (room.state === 'round_active') {
      const song = room.songs[room.currentRound];
      const elapsedMs = Math.max(0, Date.now() - room.roundStartTime);
      const remainingSeconds = Math.max(1, Math.ceil((room.roundDuration * 1000 - elapsedMs) / 1000));
      const songTitle = song ? song.title : '';
      syncData = {
        round: room.currentRound + 1,
        totalRounds: room.songs.length,
        duration: remainingSeconds,
        fullDuration: room.roundDuration,
        hintLength: songTitle.replace(/\s+/g, '').length,
        wordCount: songTitle.trim().split(/\s+/).filter(Boolean).length,
        players: playerList,
        leaderboard,
        fastestCorrect: buildFastestCorrectList(room),
        totalAnswered: room.roundAnswers.size,
        totalPlayers: room.players.size,
      };
    } else if (room.state === 'round_ended') {
      syncData = {
        roundEndData: buildRoundEndPayload(room),
        players: playerList,
      };
    } else if (room.state === 'game_over') {
      syncData = {
        gameOverData: {
          leaderboard,
          totalRounds: room.songs.length,
        },
        players: playerList,
      };
    }

    console.log(`Màn hình LED (${socket.id}) kết nối vào phòng ${normalizedCode} (trạng thái: ${room.state})`);

    if (typeof callback === 'function') {
      callback({
        success: true,
        roomCode: normalizedCode,
        roomState: room.state,
        theme: room.theme || 'christmas',
        bgBlur: typeof room.bgBlur === 'number' ? room.bgBlur : 17,
        syncData,
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 1c. set-theme & set-bg-blur — Chủ phòng đổi chủ đề & độ mờ video nền
  // ---------------------------------------------------------------------------
  const ALLOWED_THEMES = new Set(['christmas', 'cosmic', 'sunset', 'ocean']);
  socket.on('set-theme', (data) => {
    const { theme } = data || {};
    if (!socket.isHost || !socket.roomCode) return;
    if (!ALLOWED_THEMES.has(theme)) return;

    const room = rooms.get(socket.roomCode);
    if (!room) return;

    room.theme = theme;
    io.to(room.code).emit('theme-changed', { theme });
  });

  socket.on('set-bg-blur', (data) => {
    const { blur } = data || {};
    if (!socket.isHost || !socket.roomCode) return;
    const clamped = Math.max(0, Math.min(24, Math.round(Number(blur) || 0)));

    const room = rooms.get(socket.roomCode);
    if (!room) return;

    room.bgBlur = clamped;
    io.to(room.code).emit('bg-blur-changed', { blur: clamped });
  });

  // ---------------------------------------------------------------------------
  // 2. join-room — Người chơi tham gia phòng (hỗ trợ cả người vào sau khi đã bắt đầu)
  // ---------------------------------------------------------------------------
  socket.on('join-room', (data, callback) => {
    const { roomCode, playerName } = data || {};
    const normalizedCode = (roomCode || '').trim().toUpperCase();
    // Kiểm tra phòng tồn tại
    const room = rooms.get(normalizedCode);
    if (!room) {
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Phòng không tồn tại.' });
      }
      return;
    }

    // Chỉ từ chối nếu trò chơi đã kết thúc hẳn
    if (room.state === 'game_over') {
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Trò chơi đã kết thúc.' });
      }
      return;
    }

    // Kiểm tra tên người chơi hợp lệ
    if (!playerName || !playerName.trim()) {
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Vui lòng nhập tên của bạn.' });
      }
      return;
    }

    const trimmedName = playerName.trim();

    // Kiểm tra tên có chứa từ ngữ bậy bạ / lăng mạ / chửi thề không
    if (isProfaneName(trimmedName)) {
      if (typeof callback === 'function') {
        callback({
          success: false,
          error: '⚠️ Tên không phù hợp (chứa từ ngữ thiếu văn minh/chửi thề). Vui lòng đặt tên lịch sự nhé!',
        });
      }
      return;
    }

    // Tạo đối tượng người chơi
    const player = {
      id: socket.id,
      name: trimmedName,
      score: 0,
      correctAnswers: 0,
      totalAnswers: 0,
      fastestTime: Infinity,
      roundResults: [],
    };

    // Thêm người chơi vào phòng
    room.players.set(socket.id, player);

    // Socket tham gia room channel
    socket.join(normalizedCode);
    socket.roomCode = normalizedCode;
    socket.isHost = false;
    socket.isDisplay = false;

    console.log(`${trimmedName} (${socket.id}) tham gia phòng ${normalizedCode} (trạng thái: ${room.state})`);

    // Gửi danh sách người chơi cập nhật cho cả phòng (gom nhịp 250ms cho 150+ học sinh)
    broadcastPlayerList(room, 'player-joined', { joinedPlayerName: trimmedName });

    if (room.state === 'round_active') {
      emitLiveRoundUpdate(room);
    }

    // Chuẩn bị dữ liệu đồng bộ cho người tham gia sau
    let syncData = null;
    if (room.state === 'round_active') {
      const song = room.songs[room.currentRound];
      const elapsedMs = Math.max(0, Date.now() - room.roundStartTime);
      const remainingSeconds = Math.max(1, Math.ceil((room.roundDuration * 1000 - elapsedMs) / 1000));
      const elapsedSeconds = Math.floor(elapsedMs / 1000);
      const songTitle = song ? song.title : '';
      syncData = {
        round: room.currentRound + 1,
        totalRounds: room.songs.length,
        audioUrl: song ? song.url : '',
        duration: remainingSeconds,
        fullDuration: room.roundDuration,
        elapsedSeconds,
        hintLength: songTitle.replace(/\s+/g, '').length,
        wordCount: songTitle.trim().split(/\s+/).filter(Boolean).length,
      };
    } else if (room.state === 'round_ended') {
      syncData = {
        roundEndData: buildRoundEndPayload(room),
      };
    } else if (room.state === 'playing') {
      syncData = {
        totalRounds: room.songs.length,
      };
    }

    if (typeof callback === 'function') {
      callback({
        success: true,
        roomCode: normalizedCode,
        playerName: trimmedName,
        roomState: room.state,
        theme: room.theme || 'christmas',
        bgBlur: typeof room.bgBlur === 'number' ? room.bgBlur : 17,
        syncData,
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 3. update-songs — Host cập nhật danh sách bài hát
  // ---------------------------------------------------------------------------
  socket.on('update-songs', (data) => {
    // Chỉ host mới được cập nhật
    if (!socket.isHost || !socket.roomCode) return;

    const room = rooms.get(socket.roomCode);
    if (!room) return;

    const { songs } = data || {};
    room.songs = Array.isArray(songs) ? songs : [];
  });

  // ---------------------------------------------------------------------------
  // 4. start-game — Bắt đầu trò chơi
  // ---------------------------------------------------------------------------
  socket.on('start-game', (data, callback) => {
    if (typeof data === 'function') {
      callback = data;
      data = {};
    }

    if (!socket.isHost || !socket.roomCode) {
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Bạn không phải host.' });
      }
      return;
    }

    const room = rooms.get(socket.roomCode);
    if (!room) {
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Phòng không tồn tại.' });
      }
      return;
    }

    if (data && data.duration) {
      room.roundDuration = Math.max(5, Math.min(120, parseInt(data.duration, 10) || 30));
    }

    // Kiểm tra có bài hát (cho phép bắt đầu ngay cả khi người chơi sẽ vào sau qua QR ở góc)
    if (!room.songs || room.songs.length === 0) {
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Vui lòng thêm ít nhất 1 bài hát.' });
      }
      return;
    }

    // Reset điểm số tất cả người chơi
    room.players.forEach((player) => {
      player.score = 0;
      player.correctAnswers = 0;
      player.totalAnswers = 0;
      player.fastestTime = Infinity;
      player.roundResults = [];
    });

    // Cập nhật trạng thái phòng
    room.state = 'playing';
    room.currentRound = -1;

    // Gửi danh sách người chơi cho sự kiện game-started
    const playerList = [];
    room.players.forEach((p) => {
      playerList.push({ id: p.id, name: p.name, score: p.score });
    });

    // Thông báo cho cả phòng
    io.to(room.code).emit('game-started', {
      totalRounds: room.songs.length,
      players: playerList,
    });

    console.log(`Trò chơi bắt đầu tại phòng ${room.code} — ${room.songs.length} lượt, ${room.players.size} người chơi`);

    if (typeof callback === 'function') {
      callback({ success: true });
    }
  });

  // ---------------------------------------------------------------------------
  // 5. next-round — Chuyển sang lượt tiếp theo
  // ---------------------------------------------------------------------------
  socket.on('next-round', (callback) => {
    if (!socket.isHost || !socket.roomCode) {
      if (typeof callback === 'function') {
        callback({ success: false });
      }
      return;
    }

    const room = rooms.get(socket.roomCode);
    if (!room) {
      if (typeof callback === 'function') {
        callback({ success: false });
      }
      return;
    }

    if (room.state === 'game_over') {
      if (typeof callback === 'function') {
        callback({ success: true, gameOver: true });
      }
      return;
    }

    // Tăng lượt chơi
    room.currentRound++;

    // Kiểm tra đã hết bài hát chưa
    if (room.currentRound >= room.songs.length) {
      endGame(room);
      if (typeof callback === 'function') {
        callback({ success: true, gameOver: true });
      }
      return;
    }

    // Dọn dẹp timer cũ nếu còn
    clearRoomTimers(room);

    // Chuẩn bị lượt mới
    const song = room.songs[room.currentRound];
    const songTitle = (song && song.title) ? String(song.title) : '';
    room.state = 'round_active';
    room.roundAnswers = new Map();
    room.winnerFound = false;
    room.roundStartTime = Date.now();

    // Đặt timer tự động kết thúc lượt sau roundDuration giây
    room.roundTimer = setTimeout(() => {
      endRound(room);
    }, room.roundDuration * 1000);

    // Đếm số ký tự KHÔNG tính dấu cách
    const charCountWithoutSpaces = songTitle.replace(/\s+/g, '').length;
    const wordCount = songTitle.trim().split(/\s+/).filter(Boolean).length;

    // Thông báo bắt đầu lượt cho cả phòng (KHÔNG gửi đáp án song.title)
    io.to(room.code).emit('round-start', {
      round: room.currentRound + 1,       // 1-based
      totalRounds: room.songs.length,
      audioUrl: song ? song.url : '',
      duration: room.roundDuration,
      hintLength: charCountWithoutSpaces, // Gợi ý: số ký tự KHÔNG tính dấu cách
      wordCount: wordCount,               // Số từ
    });

    // Gửi riêng đáp án câu hiện tại cho Host/MC (không gửi cho Display hoặc Players)
    const hostSocket = io.sockets.sockets.get(room.hostSocketId);
    if (hostSocket) {
      hostSocket.emit('host-round-answer', {
        round: room.currentRound + 1,
        totalRounds: room.songs.length,
        correctAnswer: songTitle,
      });
    }

    // Gửi trạng thái leaderboard trực tiếp ban đầu của lượt cho LED Display & Host
    emitLiveRoundUpdate(room);

    console.log(`Phòng ${room.code} — Lượt ${room.currentRound + 1}/${room.songs.length}: "${songTitle}"`);

    if (typeof callback === 'function') {
      callback({
        success: true,
        gameOver: false,
        round: room.currentRound + 1,
        correctAnswer: songTitle,
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 6. submit-answer — Người chơi gửi đáp án
  // ---------------------------------------------------------------------------
  socket.on('submit-answer', (data, callback) => {
    const { answer } = data || {};
    const roomCode = socket.roomCode;
    const room = roomCode ? rooms.get(roomCode) : null;

    // Kiểm tra phòng và trạng thái
    if (!room || room.state !== 'round_active') {
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Lượt chơi chưa bắt đầu hoặc đã kết thúc.' });
      }
      return;
    }

    // Kiểm tra người chơi tồn tại trong phòng
    const player = room.players.get(socket.id);
    if (!player) {
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Bạn không ở trong phòng này.' });
      }
      return;
    }

    // Kiểm tra đã trả lời chưa
    if (room.roundAnswers.has(socket.id)) {
      if (typeof callback === 'function') {
        callback({ success: false, error: 'Bạn đã trả lời rồi.' });
      }
      return;
    }

    // Tính thời gian phản hồi (ms)
    const responseTime = Date.now() - room.roundStartTime;

    // Kiểm tra đáp án
    const currentSong = room.songs[room.currentRound];
    const correct = isAnswerCorrect(answer, currentSong.title);

    // Xác định có phải người đầu tiên trả lời đúng không
    let isFirst = false;
    if (correct && !room.winnerFound) {
      isFirst = true;
      room.winnerFound = true;
    }

    // Tính điểm
    // Đúng: 1000 - floor(responseTime / (roundDuration * 10)) + bonus 500 nếu là người đầu tiên
    // Sai: 0 điểm
    let score = 0;
    if (correct) {
      score = Math.max(0, 1000 - Math.floor(responseTime / (room.roundDuration * 10)));
      if (isFirst) {
        score += 500;
      }
    }

    // Lưu câu trả lời
    const answerData = {
      answer,
      time: responseTime,
      correct,
      isFirst,
      score,
    };
    room.roundAnswers.set(socket.id, answerData);

    // Cập nhật thống kê người chơi
    player.score += score;
    player.totalAnswers++;
    if (correct) {
      player.correctAnswers++;
      if (responseTime < player.fastestTime) {
        player.fastestTime = responseTime;
      }
    }
    player.roundResults.push({
      round: room.currentRound + 1,
      answer,
      correct,
      time: responseTime,
      score,
      isFirst,
    });

    // Thông báo cho host biết ai đã trả lời (không tiết lộ đáp án)
    const hostSocket = io.sockets.sockets.get(room.hostSocketId);
    if (hostSocket) {
      hostSocket.emit('player-answered', {
        playerId: player.id,
        playerName: player.name,
        answered: true,
        totalAnswered: room.roundAnswers.size,
        totalPlayers: room.players.size,
      });
    }

    // Cập nhật bảng xếp hạng trực tiếp + danh sách trả lời nhanh nhất lên LED Display & Host
    const allAnswered = room.roundAnswers.size >= room.players.size;
    emitLiveRoundUpdate(room, allAnswered);

    // Phản hồi cho người chơi
    if (typeof callback === 'function') {
      callback({
        success: true,
        correct,
        time: responseTime,
        score,
        isFirst,
      });
    }

    // Kiểm tra nếu tất cả đã trả lời → kết thúc lượt sau 1 giây
    if (room.roundAnswers.size >= room.players.size) {
      clearRoomTimers(room);
      room.autoEndTimer = setTimeout(() => {
        room.autoEndTimer = null;
        // Kiểm tra lại trạng thái trước khi kết thúc (tránh race condition)
        if (room.state === 'round_active') {
          endRound(room);
        }
      }, 1000);
    }
  });

  // ---------------------------------------------------------------------------
  // 7. end-round — Host kết thúc lượt thủ công
  // ---------------------------------------------------------------------------
  socket.on('end-round', () => {
    if (!socket.isHost || !socket.roomCode) return;

    const room = rooms.get(socket.roomCode);
    if (!room) return;

    if (room.state === 'round_active') {
      // Xoá timer và kết thúc lượt
      clearRoomTimers(room);
      endRound(room);
    } else if (room.state === 'round_ended') {
      // Re-emit round-end để host không bao giờ bị kẹt lại màn hình game
      socket.emit('round-end', buildRoundEndPayload(room));
    }
  });

  // ---------------------------------------------------------------------------
  // 7b. end-game — Host kết thúc trò chơi sớm bất kỳ lúc nào
  // ---------------------------------------------------------------------------
  socket.on('end-game', (callback) => {
    if (!socket.isHost || !socket.roomCode) {
      if (typeof callback === 'function') callback({ success: false });
      return;
    }

    const room = rooms.get(socket.roomCode);
    if (!room) {
      if (typeof callback === 'function') callback({ success: false });
      return;
    }

    endGame(room);
    if (typeof callback === 'function') callback({ success: true });
  });

  // ---------------------------------------------------------------------------
  // 7c. kick-player — Host mời/kick người chơi ra khỏi phòng
  // ---------------------------------------------------------------------------
  socket.on('kick-player', (data, callback) => {
    const { playerId } = data || {};
    if (!socket.isHost || !socket.roomCode) {
      if (typeof callback === 'function') callback({ success: false, error: 'Bạn không phải chủ phòng.' });
      return;
    }

    const room = rooms.get(socket.roomCode);
    if (!room || !playerId) {
      if (typeof callback === 'function') callback({ success: false, error: 'Không tìm thấy người chơi.' });
      return;
    }

    const player = room.players.get(playerId);
    if (!player) {
      if (typeof callback === 'function') callback({ success: false, error: 'Người chơi không còn trong phòng.' });
      return;
    }

    const kickedName = player.name;
    room.players.delete(playerId);
    room.roundAnswers.delete(playerId);

    // Thông báo riêng cho người bị kick và cho rời room channel
    const targetSocket = io.sockets.sockets.get(playerId);
    if (targetSocket) {
      targetSocket.emit('kicked', {
        reason: '🚫 Bạn đã bị chủ phòng mời ra khỏi phòng.',
      });
      targetSocket.leave(room.code);
      targetSocket.roomCode = null;
    }

    console.log(`Host đã kick ${kickedName} (${playerId}) khỏi phòng ${room.code}`);

    // Cập nhật danh sách người chơi & bảng xếp hạng cho cả phòng (gồm cả LED Display)
    const playerList = [];
    room.players.forEach((p) => {
      playerList.push({ id: p.id, name: p.name, score: p.score });
    });
    io.to(room.code).emit('player-left', {
      players: playerList,
      leaderboard: getLeaderboard(room),
      kickedPlayerName: kickedName,
    });

    if (room.state === 'round_active') {
      emitLiveRoundUpdate(room);
      if (room.players.size > 0 && room.roundAnswers.size >= room.players.size) {
        clearRoomTimers(room);
        room.autoEndTimer = setTimeout(() => {
          room.autoEndTimer = null;
          if (room.state === 'round_active') {
            endRound(room);
          }
        }, 1000);
      }
    }

    if (typeof callback === 'function') {
      callback({ success: true, kickedPlayerName: kickedName });
    }
  });

  // ---------------------------------------------------------------------------
  // 8. disconnect — Xử lý ngắt kết nối
  // ---------------------------------------------------------------------------
  socket.on('disconnect', () => {
    console.log(`Client disconnected: ${socket.id}`);

    const roomCode = socket.roomCode;
    if (!roomCode) return;

    const room = rooms.get(roomCode);
    if (!room) return;

    if (socket.isHost) {
      // Host ngắt kết nối → đóng phòng
      console.log(`Host rời phòng ${roomCode} — đóng phòng`);

      // Thông báo cho tất cả người chơi và màn hình LED
      io.to(roomCode).emit('room-closed');

      // Xoá timer nếu có
      clearRoomTimers(room);

      // Dọn dẹp file đã upload
      cleanupRoomFiles(room);

      // Xoá phòng
      rooms.delete(roomCode);
    } else if (socket.isDisplay) {
      // Màn hình LED ngắt kết nối — không ảnh hưởng tới người chơi
      if (room.displays) {
        room.displays.delete(socket.id);
      }
      console.log(`Màn hình LED (${socket.id}) rời phòng ${roomCode}`);
    } else {
      // Người chơi ngắt kết nối → xoá khỏi phòng
      const player = room.players.get(socket.id);
      const playerName = player ? player.name : 'Unknown';

      room.players.delete(socket.id);
      room.roundAnswers.delete(socket.id);

      console.log(`${playerName} rời phòng ${roomCode}`);

      // Thông báo cho phòng
      const playerList = [];
      room.players.forEach((p) => {
        playerList.push({ id: p.id, name: p.name, score: p.score });
      });
      io.to(roomCode).emit('player-left', {
        players: playerList,
        leaderboard: getLeaderboard(room),
      });

      if (room.state === 'round_active') {
        emitLiveRoundUpdate(room);
      }

      // Nếu đang chơi và tất cả người chơi còn lại đã trả lời → kết thúc lượt sau 1 giây
      if (room.state === 'round_active' && room.players.size > 0 && room.roundAnswers.size >= room.players.size) {
        clearRoomTimers(room);
        room.autoEndTimer = setTimeout(() => {
          room.autoEndTimer = null;
          if (room.state === 'round_active') {
            endRound(room);
          }
        }, 1000);
      }
    }
  });
});

// =============================================================================
// Khởi động server
// =============================================================================

if (!process.env.DISABLE_AUTO_LISTEN) {
  server.listen(PORT, '0.0.0.0', () => {
    const lanIp = getLanIpAddress();
    console.log(`🎵 Music Quiz Game server running:`);
    console.log(`   - Local: http://localhost:${PORT}`);
    if (lanIp && lanIp !== 'localhost') {
      console.log(`   - Wi-Fi / LAN: http://${lanIp}:${PORT}`);
    }
  });
}

module.exports = server;
module.exports.app = app;
module.exports.io = io;
module.exports.rooms = rooms;
module.exports.helpers = {
  normalizeString,
  levenshtein,
  isAnswerCorrect,
  isProfaneName,
  extractSongTitleOnly,
  getLeaderboard,
  buildRoundEndPayload,
  buildFastestCorrectList,
};
