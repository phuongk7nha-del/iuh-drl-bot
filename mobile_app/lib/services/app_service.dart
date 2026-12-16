import 'package:flutter/foundation.dart';
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import 'package:url_launcher/url_launcher.dart';
import '../data/mock_data.dart';
import '../models/models.dart';

class AppService {
  static const defaultSupabaseUrl = String.fromEnvironment('SUPABASE_URL');
  static const defaultSupabaseAnonKey = String.fromEnvironment('SUPABASE_ANON_KEY');
  static const bool uiPreview = bool.fromEnvironment('UI_PREVIEW', defaultValue: false);

  static const _prefUrl = 'supabase_url';
  static const _prefKey = 'supabase_anon_key';
  static const _prefThemeMode = 'theme_mode';

  String activeUrl = '';
  String activeAnonKey = '';
  bool isInitialized = false;

  bool get isLiveConfigured =>
      activeUrl.isNotEmpty && activeAnonKey.isNotEmpty && !uiPreview && isInitialized;

  bool get hasActiveSession =>
      isLiveConfigured && Supabase.instance.client.auth.currentSession != null;

  Future<void> initServerConfig() async {
    final prefs = await SharedPreferences.getInstance();
    final savedUrl = (prefs.getString(_prefUrl) ?? '').trim();
    final savedKey = (prefs.getString(_prefKey) ?? '').trim();

    activeUrl = savedUrl.isNotEmpty ? savedUrl : defaultSupabaseUrl.trim();
    activeAnonKey = savedKey.isNotEmpty ? savedKey : defaultSupabaseAnonKey.trim();

    if (activeUrl.isNotEmpty && activeAnonKey.isNotEmpty && !uiPreview) {
      await _initSupabase(activeUrl, activeAnonKey);
    }
  }

  Future<void> _initSupabase(String url, String key) async {
    try {
      await Supabase.instance.dispose();
    } catch (_) {}
    await Supabase.initialize(url: url, publishableKey: key);
    isInitialized = true;
  }

  Future<void> saveServerConfig(String url, String anonKey) async {
    final cleanUrl = url.trim().replaceAll(RegExp(r'/+$'), '');
    final cleanKey = anonKey.trim();
    if (!cleanUrl.startsWith('https://') || cleanKey.isEmpty) {
      throw ArgumentError('URL phải bắt đầu bằng https:// và Anon Key không được để trống');
    }

    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_prefUrl, cleanUrl);
    await prefs.setString(_prefKey, cleanKey);

    activeUrl = cleanUrl;
    activeAnonKey = cleanKey;
    if (!uiPreview) {
      await _initSupabase(cleanUrl, cleanKey);
    }
  }

  Future<void> resetServerConfig({String? fcmToken}) async {
    if (isLiveConfigured) {
      await signOutAndCleanToken(fcmToken);
    }
    try {
      await Supabase.instance.dispose();
    } catch (_) {}

    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_prefUrl);
    await prefs.remove(_prefKey);

    activeUrl = defaultSupabaseUrl.trim();
    activeAnonKey = defaultSupabaseAnonKey.trim();
    isInitialized = false;
    if (activeUrl.isNotEmpty && activeAnonKey.isNotEmpty && !uiPreview) {
      await _initSupabase(activeUrl, activeAnonKey);
    }
  }

  Future<void> signIn(String email, String password) async {
    if (!isLiveConfigured) {
      throw StateError('Chưa cấu hình máy chủ Supabase');
    }
    await Supabase.instance.client.auth.signInWithPassword(
      email: email.trim(),
      password: password,
    );
  }

  Future<BotSnapshot> fetchSnapshot() async {
    if (!isLiveConfigured) return buildMockSnapshot();
    final row = await Supabase.instance.client
        .from('bot_state')
        .select('snapshot')
        .eq('id', 'default')
        .maybeSingle();
    if (row == null || row['snapshot'] is! Map<String, dynamic>) {
      return buildMockSnapshot();
    }
    return BotSnapshot.fromJson(row['snapshot'] as Map<String, dynamic>);
  }

  Future<UserConfig> fetchUserConfig() async {
    if (!isLiveConfigured) return const UserConfig();
    final uid = Supabase.instance.client.auth.currentUser?.id;
    if (uid == null) return const UserConfig();
    final row = await Supabase.instance.client
        .from('user_config')
        .select('auto_register_enabled, auto_register_days, buffer_minutes')
        .eq('user_id', uid)
        .maybeSingle();
    if (row == null) return const UserConfig();
    return UserConfig.fromJson(row);
  }

  Future<void> saveUserConfig(UserConfig cfg) async {
    if (!isLiveConfigured) return;
    final uid = Supabase.instance.client.auth.currentUser?.id;
    if (uid == null) return;
    await Supabase.instance.client.from('user_config').upsert({
      'user_id': uid,
      'auto_register_enabled': cfg.autoRegisterEnabled,
      'auto_register_days': cfg.autoRegisterDays,
      'buffer_minutes': cfg.bufferMinutes,
      'updated_at': DateTime.now().toIso8601String(),
    });
  }

  Future<void> upsertFcmToken(String token) async {
    if (!isLiveConfigured || token.isEmpty) return;
    final uid = Supabase.instance.client.auth.currentUser?.id;
    if (uid == null) return;
    await Supabase.instance.client.from('device_tokens').upsert({
      'token': token,
      'user_id': uid,
      'platform': defaultTargetPlatform == TargetPlatform.iOS ? 'ios' : 'android',
      'updated_at': DateTime.now().toIso8601String(),
    });
  }

  Future<void> signOutAndCleanToken(String? currentToken) async {
    if (!isLiveConfigured) return;
    if (currentToken != null && currentToken.isNotEmpty) {
      try {
        await Supabase.instance.client.from('device_tokens').delete().eq('token', currentToken);
      } catch (_) {}
    }
    await Supabase.instance.client.auth.signOut();
  }

  Future<Map<String, String>> loadLocalMarks() async {
    final prefs = await SharedPreferences.getInstance();
    final saved = prefs.getStringList('f2_marks') ?? [];
    final out = <String, String>{};
    for (final item in saved) {
      final idx = item.indexOf(':');
      if (idx > 0) out[item.substring(0, idx)] = item.substring(idx + 1);
    }
    return out;
  }

  Future<void> saveLocalMarks(Map<String, String> marks) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setStringList(
      'f2_marks',
      marks.entries.map((e) => '${e.key}:${e.value}').toList(),
    );
  }

  Future<ThemeMode> loadThemeMode() async {
    final prefs = await SharedPreferences.getInstance();
    switch (prefs.getString(_prefThemeMode)) {
      case 'light':
        return ThemeMode.light;
      case 'dark':
        return ThemeMode.dark;
      default:
        return ThemeMode.system;
    }
  }

  Future<void> saveThemeMode(ThemeMode mode) async {
    final prefs = await SharedPreferences.getInstance();
    final val = mode == ThemeMode.light
        ? 'light'
        : mode == ThemeMode.dark
            ? 'dark'
            : 'system';
    await prefs.setString(_prefThemeMode, val);
  }

  Future<void> openUrl(String url) async {
    final uri = Uri.tryParse(url);
    if (uri != null) {
      await launchUrl(uri, mode: LaunchMode.externalApplication);
    }
  }

  Future<void> addToGoogleCalendar(DrlEvent ev, String fallbackUrl) async {
    String fmt(String iso) => iso.replaceAll('-', '').replaceAll(':', '').split('+').first;
    final dates = (ev.startIso.isNotEmpty && ev.endIso.isNotEmpty)
        ? '&dates=${fmt(ev.startIso)}/${fmt(ev.endIso)}'
        : '';
    final uri = Uri.parse(
      'https://calendar.google.com/calendar/render?action=TEMPLATE'
      '&text=${Uri.encodeComponent(ev.title)}'
      '$dates'
      '&location=${Uri.encodeComponent(ev.location)}'
      '&details=${Uri.encodeComponent('Đăng ký tại: $fallbackUrl')}',
    );
    await launchUrl(uri, mode: LaunchMode.externalApplication);
  }
}
