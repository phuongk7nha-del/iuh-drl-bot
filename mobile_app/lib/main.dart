import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'data/mock_data.dart';
import 'models/models.dart';
import 'screens/account_tab.dart';
import 'screens/events_tab.dart';
import 'screens/login_screen.dart';
import 'screens/schedule_tab.dart';
import 'services/app_service.dart';
import 'widgets/preview_switcher.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final service = AppService();
  await service.initServerConfig();

  if (!kIsWeb && !AppService.uiPreview) {
    try {
      await Firebase.initializeApp();
    } catch (_) {
      // Optional Firebase: APK runs normally without google-services.json
    }
  }
  runApp(IuhDrlApp(service: service));
}

class IuhDrlApp extends StatefulWidget {
  final AppService? service;
  const IuhDrlApp({super.key, this.service});

  @override
  State<IuhDrlApp> createState() => _IuhDrlAppState();
}

class _IuhDrlAppState extends State<IuhDrlApp> {
  late final AppService _service = widget.service ?? AppService();
  ThemeMode _themeMode = ThemeMode.system;

  @override
  void initState() {
    super.initState();
    _service.loadThemeMode().then((m) {
      if (mounted) setState(() => _themeMode = m);
    });
  }

  void _setThemeMode(ThemeMode mode) {
    setState(() => _themeMode = mode);
    _service.saveThemeMode(mode);
  }

  @override
  Widget build(BuildContext context) {
    const seed = Color(0xFF2563EB);
    return MaterialApp(
      title: 'IUH ĐRL',
      debugShowCheckedModeBanner: false,
      themeMode: _themeMode,
      theme: ThemeData(colorScheme: ColorScheme.fromSeed(seedColor: seed, brightness: Brightness.light), useMaterial3: true),
      darkTheme: ThemeData(colorScheme: ColorScheme.fromSeed(seedColor: seed, brightness: Brightness.dark), useMaterial3: true),
      home: HomeShell(
        service: _service,
        themeMode: _themeMode,
        onThemeChange: _setThemeMode,
      ),
    );
  }
}

class HomeShell extends StatefulWidget {
  final AppService service;
  final ThemeMode themeMode;
  final ValueChanged<ThemeMode> onThemeChange;
  const HomeShell({
    super.key,
    required this.service,
    required this.themeMode,
    required this.onThemeChange,
  });

  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> {
  late bool _loggedIn = AppService.uiPreview || widget.service.hasActiveSession;
  bool _previewLogin = false;
  int _tab = 0;
  EventFilter _filter = EventFilter.all;
  BotSnapshot _snapshot = buildMockSnapshot();
  UserConfig _userConfig = const UserConfig();
  Map<String, String> _localMarks = {};
  bool _savingConfig = false;
  String? _fcmToken;

  @override
  void initState() {
    super.initState();
    _initData();
    _initFcm();
  }

  Future<void> _initData() async {
    final marks = await widget.service.loadLocalMarks();
    if (mounted) setState(() => _localMarks = marks);
    if (_loggedIn) {
      await _refreshAll();
    }
  }

  Future<void> _initFcm() async {
    if (!widget.service.isLiveConfigured || kIsWeb) return;
    try {
      final messaging = FirebaseMessaging.instance;
      await messaging.requestPermission();
      final token = await messaging.getToken();
      if (token != null) {
        _fcmToken = token;
        await widget.service.upsertFcmToken(token);
      }
      messaging.onTokenRefresh.listen((newTok) {
        _fcmToken = newTok;
        widget.service.upsertFcmToken(newTok);
      });
      // U8: Tapping push opens Tab 1, filters openFree, and refreshes snapshot
      FirebaseMessaging.onMessageOpenedApp.listen((_) {
        if (!mounted) return;
        setState(() {
          _tab = 0;
          _filter = EventFilter.openFree;
        });
        _refreshAll();
      });
    } catch (_) {
      // Optional Firebase: ignore when Firebase is not configured
    }
  }

  Future<void> _refreshAll() async {
    final snap = await widget.service.fetchSnapshot();
    final cfg = await widget.service.fetchUserConfig();
    if (mounted) {
      setState(() {
        _snapshot = snap;
        _userConfig = cfg;
      });
    }
  }

  Future<void> _toggleMark(String id, String value) async {
    final next = Map<String, String>.from(_localMarks);
    if (next[id] == value) {
      next.remove(id);
    } else {
      next[id] = value;
    }
    setState(() => _localMarks = next);
    await widget.service.saveLocalMarks(next);
  }

  Future<void> _updateConfig(UserConfig cfg) async {
    setState(() {
      _userConfig = cfg;
      _savingConfig = true;
    });
    await widget.service.saveUserConfig(cfg);
    if (mounted) setState(() => _savingConfig = false);
  }

  void _openDetailSheet(DrlEvent ev) {
    showModalBottomSheet(
      context: context,
      showDragHandle: true,
      builder: (ctx) => Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(ev.title, style: Theme.of(ctx).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.bold)),
            const SizedBox(height: 8),
            Text('🕒 ${ev.timeText.isNotEmpty ? ev.timeText : "Chưa rõ"}'),
            Text('📍 ${ev.location.isNotEmpty ? ev.location : "Chưa rõ"}'),
            Text('⭐ ${ev.points.isNotEmpty ? "${ev.points} điểm" : "N/A"} • ${ev.conflictInfo.label}'),
            const SizedBox(height: 16),
            FilledButton.icon(
              onPressed: () => widget.service.openUrl(_snapshot.targetUrl),
              icon: const Icon(Icons.open_in_new),
              label: const Text('Mở trang đăng ký IUH'),
            ),
            const SizedBox(height: 8),
            OutlinedButton.icon(
              onPressed: () => widget.service.addToGoogleCalendar(ev, _snapshot.targetUrl),
              icon: const Icon(Icons.event),
              label: const Text('Thêm vào Lịch điện thoại (F3)'),
            ),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: () {
                      _toggleMark(ev.id, 'interested');
                      Navigator.pop(ctx);
                    },
                    child: Text(_localMarks[ev.id] == 'interested' ? 'Bỏ Quan tâm' : '★ Quan tâm'),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: OutlinedButton(
                    onPressed: () {
                      _toggleMark(ev.id, 'registered');
                      Navigator.pop(ctx);
                    },
                    child: Text(_localMarks[ev.id] == 'registered' ? 'Bỏ Đã ĐK' : '✔ Đã tự ĐK'),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    const showPreviewBar = AppService.uiPreview;
    final showLogin = !_loggedIn || (showPreviewBar && _previewLogin);

    Widget body = showLogin
        ? LoginScreen(
            service: widget.service,
            onSuccess: () {
              setState(() {
                _loggedIn = true;
                _previewLogin = false;
              });
              _initFcm();
              _refreshAll();
            },
          )
        : Scaffold(
            appBar: AppBar(
              title: const Text('IUH ĐRL'),
              actions: [
                IconButton(
                  tooltip: 'Đổi giao diện (Hệ thống / Sáng / Tối)',
                  onPressed: () {
                    final next = widget.themeMode == ThemeMode.system
                        ? ThemeMode.light
                        : widget.themeMode == ThemeMode.light
                            ? ThemeMode.dark
                            : ThemeMode.system;
                    widget.onThemeChange(next);
                  },
                  icon: Icon(
                    widget.themeMode == ThemeMode.light
                        ? Icons.light_mode
                        : widget.themeMode == ThemeMode.dark
                            ? Icons.dark_mode
                            : Icons.brightness_auto,
                  ),
                ),
              ],
            ),
            body: IndexedStack(
              index: _tab,
              children: [
                EventsTab(
                  snapshot: _snapshot,
                  filter: _filter,
                  onFilterChange: (f) => setState(() => _filter = f),
                  localMarks: _localMarks,
                  onRefresh: _refreshAll,
                  onOpenDetail: _openDetailSheet,
                  onQuickRegister: (_) => widget.service.openUrl(_snapshot.targetUrl),
                ),
                ScheduleTab(snapshot: _snapshot, onRefresh: _refreshAll),
                AccountTab(
                  snapshot: _snapshot,
                  userConfig: _userConfig,
                  savingConfig: _savingConfig,
                  themeMode: widget.themeMode,
                  onThemeChange: widget.onThemeChange,
                  onUpdateConfig: _updateConfig,
                  onSignOut: () async {
                    await widget.service.signOutAndCleanToken(_fcmToken);
                    if (mounted) setState(() => _loggedIn = false);
                  },
                  onResetServer: () async {
                    await widget.service.resetServerConfig(fcmToken: _fcmToken);
                    if (mounted) setState(() => _loggedIn = false);
                  },
                ),
              ],
            ),
            bottomNavigationBar: NavigationBar(
              selectedIndex: _tab,
              onDestinationSelected: (i) => setState(() => _tab = i),
              destinations: const [
                NavigationDestination(icon: Icon(Icons.event_available), label: 'Sự kiện ĐRL'),
                NavigationDestination(icon: Icon(Icons.calendar_view_week), label: 'Lịch học tuần'),
                NavigationDestination(icon: Icon(Icons.tune), label: 'Bot & Tài khoản'),
              ],
            ),
          );

    if (!showPreviewBar) return body;
    return Column(
      children: [
        PreviewSwitcherBar(
          showLogin: showLogin,
          currentTab: _tab,
          themeMode: widget.themeMode,
          onToggleLogin: (v) => setState(() {
            _previewLogin = v;
            if (!v) _loggedIn = true;
          }),
          onSelectTab: (i) => setState(() {
            _loggedIn = true;
            _previewLogin = false;
            _tab = i;
          }),
          onThemeChange: widget.onThemeChange,
          onOpenSampleSheet: () {
            if (_snapshot.events.isNotEmpty) _openDetailSheet(_snapshot.events.first);
          },
        ),
        Expanded(child: body),
      ],
    );
  }
}
