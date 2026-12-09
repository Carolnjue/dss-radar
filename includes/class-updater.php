<?php
/**
 * Keeps DSS Opportunity Radar up to date from its GitHub repository (main branch).
 */
defined( 'ABSPATH' ) || exit;

final class DSS_Radar_Updater {

	const REPO   = 'Carolnjue/dss-radar';
	const BRANCH = 'main';
	const SLUG   = 'dss-radar';
	const KEY    = 'dss-radar_remote_version';

	private static $file;

	public static function init( $file ) {
		self::$file = plugin_basename( $file );
		add_filter( 'pre_set_site_transient_update_plugins', array( __CLASS__, 'check' ) );
		add_filter( 'plugins_api', array( __CLASS__, 'info' ), 20, 3 );
		add_filter( 'upgrader_source_selection', array( __CLASS__, 'fix_source' ), 10, 4 );
		add_filter( 'auto_update_plugin', array( __CLASS__, 'auto' ), 20, 2 );
		add_action( 'upgrader_process_complete', array( __CLASS__, 'done' ), 10, 2 );
	}

	public static function current() {
		if ( ! function_exists( 'get_plugin_data' ) ) {
			require_once ABSPATH . 'wp-admin/includes/plugin.php';
		}
		$d = get_plugin_data( WP_PLUGIN_DIR . '/' . self::$file, false, false );
		return $d['Version'];
	}

	public static function package() {
		return 'https://codeload.github.com/' . self::REPO . '/zip/refs/heads/' . self::BRANCH;
	}

	public static function remote( $force = false ) {
		$v = get_site_transient( self::KEY );
		if ( false !== $v && ! $force ) {
			return $v;
		}
		$v = '';
		$r = wp_remote_get( 'https://raw.githubusercontent.com/' . self::REPO . '/' . self::BRANCH . '/' . self::SLUG . '.php', array( 'timeout' => 12 ) );
		if ( ! is_wp_error( $r ) && 200 === wp_remote_retrieve_response_code( $r ) && preg_match( '/^\s*\*\s*Version:\s*([0-9.]+)/mi', wp_remote_retrieve_body( $r ), $m ) ) {
			$v = $m[1];
		}
		set_site_transient( self::KEY, $v, $v ? HOUR_IN_SECONDS : 30 * MINUTE_IN_SECONDS );
		return $v;
	}

	public static function check( $t ) {
		if ( ! is_object( $t ) ) {
			$t = new stdClass();
		}
		$remote = self::remote();
		$item   = (object) array(
			'id'          => 'github.com/' . self::REPO,
			'slug'        => self::SLUG,
			'plugin'      => self::$file,
			'new_version' => $remote ? $remote : self::current(),
			'url'         => 'https://github.com/' . self::REPO,
			'package'     => self::package(),
		);
		if ( $remote && version_compare( $remote, self::current(), '>' ) ) {
			$t->response[ self::$file ] = $item;
		} else {
			$t->no_update[ self::$file ] = $item;
		}
		return $t;
	}

	public static function info( $res, $action, $args ) {
		if ( 'plugin_information' !== $action || empty( $args->slug ) || self::SLUG !== $args->slug ) {
			return $res;
		}
		return (object) array(
			'name'          => 'DSS Opportunity Radar',
			'slug'          => self::SLUG,
			'version'       => self::remote(),
			'author'        => 'Pentarch Systems',
			'homepage'      => 'https://github.com/' . self::REPO,
			'download_link' => self::package(),
			'sections'      => array( 'description' => 'Tenders and opportunities board for Dynamic Smart Systems. By Pentarch Systems.' ),
		);
	}

	/** GitHub zips unpack to "<slug>-main"; rename to the plugin folder. */
	public static function fix_source( $source, $remote_source, $upgrader, $extra = array() ) {
		global $wp_filesystem;
		$base = basename( untrailingslashit( $source ) );
		$ours = ( isset( $extra['plugin'] ) && self::$file === $extra['plugin'] ) || self::SLUG . '-' . self::BRANCH === $base;
		if ( ! $ours || ! $wp_filesystem ) {
			return $source;
		}
		$target = trailingslashit( $remote_source ) . self::SLUG . '/';
		if ( untrailingslashit( $source ) !== untrailingslashit( $target ) ) {
			if ( ! $wp_filesystem->move( $source, $target, true ) ) {
				return new WP_Error( self::SLUG . '_rename', 'Could not prepare the update.' );
			}
			$source = $target;
		}
		return $source;
	}

	public static function auto( $update, $item ) {
		return ( isset( $item->plugin ) && self::$file === $item->plugin ) ? true : $update;
	}

	public static function done() {
		delete_site_transient( self::KEY );
	}
}
