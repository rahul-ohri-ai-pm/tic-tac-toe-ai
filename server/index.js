const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
require('dotenv').config();

// Environment variables with defaults
const PORT = process.env.PORT || 3001;
const NODE_ENV = process.env.NODE_ENV || 'development';
const CORS_ORIGIN = process.env.CORS_ORIGIN || 'https://tic-tac-toe-ai-ashen.vercel.app';

// Log startup configuration
console.log({
  event: 'SERVER_CONFIG',
  port: PORT,
  environment: NODE_ENV,
  corsOrigin: CORS_ORIGIN,
  time: new Date().toISOString()
});

const app = express();

// Health check endpoint that matches Railway configuration
app.get('/_health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: Math.floor(process.uptime()),
    memory: process.memoryUsage(),
    isHealthy
  });
});

// Basic middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// CORS configuration
app.use(cors({
  origin: CORS_ORIGIN,
  methods: ['GET', 'POST'],
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// Create HTTP server
const server = http.createServer(app);

// Socket.IO configuration
const io = new Server(server, {
  cors: {
    origin: CORS_ORIGIN,
    methods: ['GET', 'POST'],
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization']
  },
  transports: ['websocket', 'polling'],
  pingTimeout: 60000,
  pingInterval: 25000
});

// Track connection state
let isHealthy = true;

// Root endpoint for basic health check
app.get('/', (req, res) => {
  res.sendStatus(200);
});

// Detailed health check endpoint
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    uptime: process.uptime()
  });
});

// Store active games
const games = new Map();
let activeConnections = 0;

// Game logic functions
const generateRoomId = () => {
  let id;
  do {
    id = Math.random().toString(36).substring(2, 8);
  } while (games.has(id));
  return id;
};

// Ends every game this socket is in and tells the opponent, whose screen then goes back to the start.
const leaveGames = (socket) => {
  for (const roomId of [...socket.rooms]) {
    if (!games.delete(roomId)) continue;
    socket.to(roomId).emit('playerLeft');
    io.in(roomId).socketsLeave(roomId);
  }
};

const checkWinner = (board) => {
  const lines = [
    [0, 1, 2], [3, 4, 5], [6, 7, 8],
    [0, 3, 6], [1, 4, 7], [2, 5, 8],
    [0, 4, 8], [2, 4, 6]
  ];

  for (const [a, b, c] of lines) {
    if (board[a] && board[a] === board[b] && board[a] === board[c]) {
      return { winner: board[a], line: [a, b, c] };
    }
  }

  return board.every(cell => cell !== null) ? { winner: 'draw', line: null } : null;
};

// Socket connection handling
io.on('connection', (socket) => {
  activeConnections++;
  console.log(`Client connected: ${socket.id} (Total: ${activeConnections})`);

  // Game event handlers
  socket.on('game:create', () => {
    leaveGames(socket);
    const roomId = generateRoomId();
    games.set(roomId, {
      players: [socket.id],
      board: Array(9).fill(null),
      currentPlayer: 'X',
      winner: null,
      winningLine: null
    });
    socket.join(roomId);
    socket.emit('game:created', { roomId, players: [socket.id] });
  });

  socket.on('game:join', (roomId) => {
    if (socket.rooms.has(roomId)) return; // double click on Join
    leaveGames(socket);
    const game = games.get(roomId);
    if (!game) {
      socket.emit('error', { message: 'Game not found' });
      return;
    }
    if (game.players.length >= 2) {
      socket.emit('error', { message: 'Game is full' });
      return;
    }
    game.players.push(socket.id);
    socket.join(roomId);
    socket.emit('game:joined', { roomId, players: game.players });
    io.to(roomId).emit('gameStarted', {
      board: game.board,
      currentPlayer: game.currentPlayer,
      players: game.players
    });
  });

  socket.on('makeMove', (move) => {
    // Anyone can send anything here, and an uncaught error stops the server for everyone.
    const { roomId, index } = move ?? {};
    const game = games.get(roomId);
    if (!game || game.winner || !Number.isInteger(index)) return;

    const playerIndex = game.players.indexOf(socket.id);
    const isValidMove = playerIndex !== -1 &&
      (game.currentPlayer === 'X' ? playerIndex === 0 : playerIndex === 1) &&
      game.board[index] === null;

    if (!isValidMove) return;

    game.board[index] = game.currentPlayer;
    const result = checkWinner(game.board);

    if (result) {
      game.winner = result.winner;
      game.winningLine = result.line;
      io.to(roomId).emit('gameOver', {
        board: game.board,
        winner: result.winner,
        winningLine: result.line,
        players: game.players
      });
    } else {
      game.currentPlayer = game.currentPlayer === 'X' ? 'O' : 'X';
      io.to(roomId).emit('moveMade', {
        board: game.board,
        currentPlayer: game.currentPlayer,
        lastMove: index,
        players: game.players
      });
    }
  });

  // Handle game reset
  socket.on('resetGame', (roomId) => {
    const game = games.get(roomId);
    // Finished games only: a second "Play Again" click must not wipe a new game's first move.
    if (game?.winner && game.players.includes(socket.id)) {
      // Reset game state
      game.board = Array(9).fill(null);
      game.currentPlayer = 'X';
      game.winner = null;
      game.winningLine = null;
      
      // Notify all players in the room
      io.to(roomId).emit('gameReset', {
        board: game.board,
        currentPlayer: game.currentPlayer,
        players: game.players
      });
    }
  });

  socket.on('leaveGame', () => leaveGames(socket));

  // 'disconnecting', because socket.rooms is already empty in 'disconnect'
  socket.on('disconnecting', () => leaveGames(socket));

  socket.on('disconnect', () => {
    activeConnections--;
    console.log(`Client disconnected: ${socket.id} (Total: ${activeConnections})`);
  });
});

// Start server
server.listen(PORT, () => {
  console.log(`Server started on port ${PORT}`);
});

// Shutdown handling
let isShuttingDown = false;

const shutdown = (signal) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log({
    event: 'SHUTDOWN_INITIATED',
    signal,
    time: new Date().toISOString(),
    activeConnections,
    activeGames: games.size,
    memoryUsage: process.memoryUsage()
  });

  server.close(() => {
    console.log({
      event: 'SERVER_CLOSED',
      time: new Date().toISOString(),
      activeConnections,
      activeGames: games.size
    });
    process.exit(0);
  });

  // Force shutdown after 10s
  setTimeout(() => {
    console.log({
      event: 'FORCE_SHUTDOWN',
      reason: 'Timeout',
      time: new Date().toISOString()
    });
    process.exit(1);
  }, 10000);
};

// Process event handlers
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (error) => {
  console.error({
    event: 'UNCAUGHT_EXCEPTION',
    error: error.message,
    stack: error.stack,
    time: new Date().toISOString()
  });
  shutdown('uncaughtException');
});
process.on('unhandledRejection', (reason) => {
  console.error({
    event: 'UNHANDLED_REJECTION',
    reason,
    time: new Date().toISOString()
  });
  shutdown('unhandledRejection');
}); 