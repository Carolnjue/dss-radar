<?php
/**
 * Serves DSS Opportunity Radar at /radar/ on this site.
 */
defined( 'ABSPATH' ) || exit;

final class DSS_Radar_App {

	const ROUTE = 'radar';

	private static $types = array(
		'html' => 'text/html; charset=utf-8',
		'js'   => 'application/javascript; charset=utf-8',
		'json' => 'application/json; charset=utf-8',
		'css'  => 'text/css; charset=utf-8',
		'png'  => 'image/png',
		'jpg'  => 'image/jpeg',
		'svg'  => 'image/svg+xml',
		'webp' => 'image/webp',
		'ico'  => 'image/x-icon',
	);

	public static function init() {
		add_action( 'init', array( __CLASS__, 'route' ), 1 );
	}

	/** Path of this request relative to the site root, without query string. */
	private static function path() {
		$uri  = isset( $_SERVER['REQUEST_URI'] ) ? (string) wp_unslash( $_SERVER['REQUEST_URI'] ) : '';
		$path = (string) wp_parse_url( $uri, PHP_URL_PATH );
		$home = (string) wp_parse_url( home_url( '/' ), PHP_URL_PATH );
		if ( $home && 0 === strpos( $path, $home ) ) {
			$path = substr( $path, strlen( $home ) );
		}
		return ltrim( rawurldecode( $path ), '/' );
	}

	public static function route() {
		$path = self::path();
		if ( self::ROUTE === $path ) {
			wp_safe_redirect( home_url( '/' . self::ROUTE . '/' ), 301 );
			exit;
		}
		if ( 0 !== strpos( $path, self::ROUTE . '/' ) ) {
			return;
		}
		$rel = substr( $path, strlen( self::ROUTE ) + 1 );
		// Staff only: the board uses the same sign-in as the Dynamic Desk.
		if ( 'api/import.php' !== $rel && ! self::allowed() ) {
			if ( 0 === strpos( $rel, 'api/' ) ) {
				nocache_headers();
				status_header( is_user_logged_in() ? 403 : 401 );
				header( 'Content-Type: application/json; charset=utf-8' );
				echo wp_json_encode( array( 'code' => 'unauthenticated', 'error' => 'Please sign in.' ) );
				exit;
			}
			// Signed in without Radar access: back to the Desk, not a sign-in loop.
			wp_safe_redirect( home_url( is_user_logged_in() ? '/desk/' : '/desk/login/?next=/radar/' ) );
			exit;
		}
		if ( 0 === strpos( $rel, 'api/' ) && class_exists( 'DSS_Radar_Store' ) ) {
			DSS_Radar_Store::handle( substr( $rel, 4 ) );
			exit;
		}
		if ( '' === $rel ) {
			$rel = 'index.html';
		}
		if ( false !== strpos( $rel, '..' ) || ! preg_match( '#^[A-Za-z0-9._/-]+$#', $rel ) ) {
			self::not_found();
		}
		$file = dirname( __DIR__ ) . '/app/' . $rel;
		if ( ! is_file( $file ) ) {
			self::not_found();
		}
		$ext = strtolower( pathinfo( $file, PATHINFO_EXTENSION ) );
		nocache_headers();
		status_header( 200 );
		header( 'Content-Type: ' . ( isset( self::$types[ $ext ] ) ? self::$types[ $ext ] : 'application/octet-stream' ) );
		header( 'X-Content-Type-Options: nosniff' );
		header( 'Referrer-Policy: same-origin' );
		header( 'X-Robots-Tag: noindex, nofollow' );
		if ( 'html' !== $ext ) {
			header( 'Cache-Control: public, max-age=3600' );
		}
		header( 'Content-Length: ' . filesize( $file ) );
		readfile( $file );
		exit;
	}

	/** Signed in as Desk staff (owner, managers and the team the Desk lets in). */
	public static function allowed() {
		if ( ! is_user_logged_in() ) {
			return false;
		}
		if ( function_exists( 'soko_can' ) ) {
			return (bool) soko_can( 'soko_radar' ); // only roles given the Radar in Team and access
		}
		if ( function_exists( 'soko_is_staff' ) ) {
			return (bool) soko_is_staff();
		}
		return current_user_can( 'edit_posts' );
	}

	private static function not_found() {
		status_header( 404 );
		header( 'Content-Type: text/plain; charset=utf-8' );
		echo 'Not found.';
		exit;
	}
}
